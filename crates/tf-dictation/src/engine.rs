//! Safe wrappers over sherpa-onnx (feature `engine`): an offline recognizer per model and the
//! Silero voice activity detector.

use std::{
    collections::VecDeque,
    ffi::{CStr, CString, c_char},
    path::Path,
};

use crate::{
    SAMPLE_RATE, VoiceError,
    catalog::{Kind, Model},
    segment::{Detector, WINDOW},
    sys,
};

/// The Silero VAD model, embedded (build.rs fetched it, sha256-pinned).
pub const SILERO_VAD: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/silero_vad.onnx"));

/// `sherpa-onnx <version>`: the linked library's own; the Android app's the pinned one it carries
/// (asking the library would open it).
pub fn version() -> String {
    #[cfg(target_os = "android")]
    return format!("sherpa-onnx {}", env!("TF_SHERPA_ONNX_VERSION"));
    #[cfg(not(target_os = "android"))]
    {
        // SAFETY: a static NUL-terminated string owned by the library.
        let v = unsafe { CStr::from_ptr(sys::SherpaOnnxGetVersionStr()) };
        format!("sherpa-onnx {}", v.to_string_lossy())
    }
}

/// C strings a config points at; they must outlive the create call only (the library copies).
#[derive(Default)]
struct Strings(Vec<CString>);

impl Strings {
    fn add(&mut self, s: &str) -> *const c_char {
        let c = CString::new(s).unwrap_or_default();
        let p = c.as_ptr();
        self.0.push(c);
        p
    }
    fn path(&mut self, dir: &Path, name: &str) -> *const c_char {
        self.add(&dir.join(name).to_string_lossy())
    }
}

/// How a recognizer searches for the text of an utterance.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Search {
    /// The best token at each step: the fastest; no hotwords.
    Greedy,
    /// sherpa-onnx's modified beam search keeping `paths` hypotheses, for a NeMo transducer with
    /// its BPE vocabulary (`Model::vocab`): a decode may carry hotwords, each token of a phrase
    /// being matched boosted by `score` (log-probability).
    Hotwords { paths: i32, score: f32 },
}

pub struct Recognizer {
    ptr: *const sys::OfflineRecognizer,
    /// Created for hotwords ([`Search::Hotwords`]): only then may a stream carry them (any other
    /// recognizer has no BPE encoder, and sherpa-onnx would dereference it).
    hotwords: bool,
}

// SAFETY: sherpa-onnx's offline recognizer is immutable after creation; decoding works on a
// stream created per call, and onnxruntime sessions may run from several threads.
unsafe impl Send for Recognizer {}
unsafe impl Sync for Recognizer {}

impl Recognizer {
    /// Loads `model` from `dir`. `language`: an ISO 639-1 code for models that take one (none
    /// = let the model detect it, where it can). [`Search::Hotwords`] needs a NeMo transducer
    /// whose vocabulary is in `dir` (sherpa-onnx ends the process when that file is missing).
    pub fn load(model: &Model, dir: &Path, language: Option<&str>, threads: usize, search: Search) -> Result<Self, VoiceError> {
        sys::usable()?;
        let mut s = Strings::default();
        // SAFETY: an all-zero config is the documented "unset" state of every field.
        let mut c: sys::OfflineRecognizerConfig = unsafe { std::mem::zeroed() };
        c.feat_config.sample_rate = SAMPLE_RATE as i32;
        c.feat_config.feature_dim = 80;
        c.model_config.num_threads = threads.clamp(1, 8) as i32;
        c.model_config.provider = s.add("cpu");
        match search {
            Search::Greedy => c.decoding_method = s.add("greedy_search"),
            Search::Hotwords { paths, score } => {
                let vocab = model.vocab.as_ref().map(|v| dir.join(v.file.name)).filter(|p| model.kind == Kind::NemoTransducer && p.is_file());
                let Some(vocab) = vocab else {
                    return Err(VoiceError::Model(format!("{} can't take hotwords (no vocabulary in {})", model.name, dir.display())));
                };
                c.decoding_method = s.add("modified_beam_search");
                c.max_active_paths = paths.max(1);
                c.hotwords_score = score;
                // Hotwords are plain words, encoded with the model's own SentencePiece vocabulary.
                c.model_config.modeling_unit = s.add("bpe");
                c.model_config.bpe_vocab = s.add(&vocab.to_string_lossy());
            }
        }
        let m = &mut c.model_config;
        match model.kind {
            Kind::NemoTransducer => {
                m.transducer.encoder = s.path(dir, "encoder.int8.onnx");
                m.transducer.decoder = s.path(dir, "decoder.int8.onnx");
                m.transducer.joiner = s.path(dir, "joiner.int8.onnx");
                m.tokens = s.path(dir, "tokens.txt");
                m.model_type = s.add("nemo_transducer");
            }
            Kind::Canary => {
                let lang = language.filter(|l| model.language_codes.contains(l)).unwrap_or(model.language_codes[0]);
                m.canary.encoder = s.path(dir, "encoder.int8.onnx");
                m.canary.decoder = s.path(dir, "decoder.int8.onnx");
                m.canary.src_lang = s.add(lang);
                m.canary.tgt_lang = s.add(lang);
                m.canary.use_pnc = 1;
                m.tokens = s.path(dir, "tokens.txt");
            }
            Kind::Whisper { prefix } => {
                m.whisper.encoder = s.path(dir, &format!("{prefix}-encoder.int8.onnx"));
                m.whisper.decoder = s.path(dir, &format!("{prefix}-decoder.int8.onnx"));
                m.whisper.language = s.add(language.unwrap_or(""));
                m.whisper.task = s.add("transcribe");
                m.whisper.tail_paddings = -1;
                m.tokens = s.path(dir, &format!("{prefix}-tokens.txt"));
            }
            Kind::MoonshineV2 => {
                m.moonshine.encoder = s.path(dir, "encoder_model.ort");
                m.moonshine.merged_decoder = s.path(dir, "decoder_model_merged.ort");
                m.tokens = s.path(dir, "tokens.txt");
            }
        }
        // SAFETY: `c` and every string it points at live until the call returns.
        let ptr = unsafe { sys::SherpaOnnxCreateOfflineRecognizer(&c) };
        drop(s);
        if ptr.is_null() {
            return Err(VoiceError::Model(format!("the speech engine couldn't load {} (files in {})", model.name, dir.display())));
        }
        Ok(Self { ptr, hotwords: matches!(search, Search::Hotwords { .. }) })
    }

    /// Text of one utterance (16 kHz mono). `hotwords`: sherpa-onnx's phrases for it
    /// ([`crate::hotwords::encode`]), used by a recognizer loaded for them, ignored by others.
    pub fn decode(&self, samples: &[f32], hotwords: Option<&CStr>) -> String {
        if samples.is_empty() {
            return String::new();
        }
        // SAFETY: the stream is created, used and destroyed here; the samples and the hotwords
        // outlive the calls; the JSON string is freed with its own destroy function after it was
        // copied. Hotwords go only to a recognizer created for them.
        unsafe {
            let stream = match hotwords.filter(|_| self.hotwords) {
                Some(h) => sys::SherpaOnnxCreateOfflineStreamWithHotwords(self.ptr, h.as_ptr()),
                None => sys::SherpaOnnxCreateOfflineStream(self.ptr),
            };
            if stream.is_null() {
                return String::new();
            }
            sys::SherpaOnnxAcceptWaveformOffline(stream, SAMPLE_RATE as i32, samples.as_ptr(), samples.len() as i32);
            sys::SherpaOnnxDecodeOfflineStream(self.ptr, stream);
            let json = sys::SherpaOnnxGetOfflineStreamResultAsJson(stream);
            let text = if json.is_null() {
                String::new()
            } else {
                let parsed = serde_json::from_slice::<serde_json::Value>(CStr::from_ptr(json).to_bytes()).ok();
                sys::SherpaOnnxDestroyOfflineStreamResultJson(json);
                parsed.and_then(|v| v.get("text").and_then(|t| t.as_str()).map(str::to_owned)).unwrap_or_default()
            };
            sys::SherpaOnnxDestroyOfflineStream(stream);
            clean(&text)
        }
    }
}

impl Drop for Recognizer {
    fn drop(&mut self) {
        // SAFETY: created by SherpaOnnxCreateOfflineRecognizer, destroyed once.
        unsafe { sys::SherpaOnnxDestroyOfflineRecognizer(self.ptr) };
    }
}

/// Trims, and drops what is no speech: punctuation alone, a model's silence markers.
pub(crate) fn clean(text: &str) -> String {
    let t = text.trim();
    if t.chars().all(|c| !c.is_alphanumeric()) {
        return String::new();
    }
    t.to_owned()
}

/// Voice activity settings.
#[derive(Debug, Clone, Copy)]
pub struct VadOpts {
    /// A pause this long ends an utterance (seconds).
    pub min_silence: f32,
    /// Shorter sounds are not speech (seconds).
    pub min_speech: f32,
    /// Longer speech is split (seconds).
    pub max_speech: f32,
}

/// Live dictation: text within about a second of a pause.
pub const DICTATION_VAD: VadOpts = VadOpts { min_silence: 0.5, min_speech: 0.25, max_speech: 20.0 };
/// Recordings: whisper-sized segments.
pub const TRANSCRIBE_VAD: VadOpts = VadOpts { min_silence: 0.5, min_speech: 0.25, max_speech: 20.0 };

/// Silero hears a soft start (a vowel: "Öffne", "Add") only some windows into it, and
/// sherpa-onnx starts an utterance just a window before the speech it heard: each utterance
/// takes this much of the audio before it along (never reaching into the one before).
const LEAD_IN: u64 = SAMPLE_RATE as u64 * 3 / 10;

pub struct Vad {
    ptr: *const sys::VoiceActivityDetector,
    /// The audio accepted lately, from stream sample `recent_from`, as far back as the
    /// detector's own buffer: where lead-ins come from.
    recent: VecDeque<f32>,
    recent_from: u64,
    keep: usize,
    /// Where the last utterance handed out ended.
    last_end: u64,
}

// SAFETY: used from one thread at a time (owned by a session or a transcription).
unsafe impl Send for Vad {}

impl Vad {
    /// `model`: the Silero model file.
    pub fn new(model: &Path, opts: VadOpts) -> Result<Self, VoiceError> {
        sys::usable()?;
        let mut s = Strings::default();
        // SAFETY: all-zero = unset, as for the recognizer.
        let mut c: sys::VadModelConfig = unsafe { std::mem::zeroed() };
        c.silero_vad.model = s.add(&model.to_string_lossy());
        c.silero_vad.threshold = 0.5;
        c.silero_vad.min_silence_duration = opts.min_silence;
        c.silero_vad.min_speech_duration = opts.min_speech;
        c.silero_vad.window_size = WINDOW as i32;
        c.silero_vad.max_speech_duration = opts.max_speech;
        c.sample_rate = SAMPLE_RATE as i32;
        c.num_threads = 1;
        c.provider = s.add("cpu");
        // Buffer: the longest utterance plus slack.
        let keep = opts.max_speech + 10.0;
        // SAFETY: `c` and its strings live until the call returns.
        let ptr = unsafe { sys::SherpaOnnxCreateVoiceActivityDetector(&c, keep) };
        drop(s);
        if ptr.is_null() {
            return Err(VoiceError::Model("the voice activity detector couldn't load".into()));
        }
        Ok(Self { ptr, recent: VecDeque::new(), recent_from: 0, keep: (keep * SAMPLE_RATE as f32) as usize, last_end: 0 })
    }
}

impl Detector for Vad {
    fn accept(&mut self, samples: &[f32]) {
        // A window per call: sherpa-onnx judges a call's audio as one (speech if any window
        // of it is) and starts an utterance two windows plus the minimum speech before the
        // call's end, so audio that piled up (a model loading, a decode running) would lose
        // the words spoken early in it.
        for window in samples.chunks(WINDOW) {
            // SAFETY: valid detector and slice.
            unsafe { sys::SherpaOnnxVoiceActivityDetectorAcceptWaveform(self.ptr, window.as_ptr(), window.len() as i32) };
        }
        self.recent.extend(samples);
        if self.recent.len() > self.keep {
            let n = self.recent.len() - self.keep;
            self.recent.drain(..n);
            self.recent_from += n as u64;
        }
    }

    fn speaking(&self) -> bool {
        // SAFETY: valid detector.
        unsafe { sys::SherpaOnnxVoiceActivityDetectorDetected(self.ptr) != 0 }
    }

    fn pop(&mut self) -> Option<(u64, Vec<f32>)> {
        // SAFETY: Front is only read while the queue is not empty; the segment is copied, then
        // destroyed and popped.
        let (start, samples) = unsafe {
            if sys::SherpaOnnxVoiceActivityDetectorEmpty(self.ptr) != 0 {
                return None;
            }
            let seg = sys::SherpaOnnxVoiceActivityDetectorFront(self.ptr);
            let out = if seg.is_null() {
                (0, Vec::new())
            } else {
                let s = &*seg;
                let samples = if s.samples.is_null() || s.n <= 0 { Vec::new() } else { std::slice::from_raw_parts(s.samples, s.n as usize).to_vec() };
                let start = s.start.max(0) as u64;
                sys::SherpaOnnxDestroySpeechSegment(seg);
                (start, samples)
            };
            sys::SherpaOnnxVoiceActivityDetectorPop(self.ptr);
            out
        };
        if samples.is_empty() {
            return Some((start, samples));
        }
        // The detector counts samples from the first one accepted, as `recent_from` does.
        let from = start.saturating_sub(LEAD_IN).max(self.last_end).max(self.recent_from);
        self.last_end = start + samples.len() as u64;
        if from >= start || start > self.recent_from + self.recent.len() as u64 {
            return Some((start, samples));
        }
        let mut out: Vec<f32> = self.recent.range((from - self.recent_from) as usize..(start - self.recent_from) as usize).copied().collect();
        out.extend_from_slice(&samples);
        Some((from, out))
    }

    fn flush(&mut self) {
        // SAFETY: valid detector.
        unsafe { sys::SherpaOnnxVoiceActivityDetectorFlush(self.ptr) };
    }
}

impl Drop for Vad {
    fn drop(&mut self) {
        // SAFETY: created by SherpaOnnxCreateVoiceActivityDetector, destroyed once.
        unsafe { sys::SherpaOnnxDestroyVoiceActivityDetector(self.ptr) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_drops_non_speech() {
        assert_eq!(clean("  Hello world. "), "Hello world.");
        assert_eq!(clean(" . "), "");
        assert_eq!(clean("…"), "");
        assert_eq!(clean("Grüß dich"), "Grüß dich");
    }

    #[test]
    fn engine_links_and_reports_its_version() {
        assert!(version().starts_with("sherpa-onnx 2."), "{}", version());
    }

    /// A detector for live dictation (its model file lives as long as the directory).
    fn dictation_vad() -> (tempfile::TempDir, Vad) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("silero_vad.onnx");
        std::fs::write(&path, SILERO_VAD).unwrap();
        let vad = Vad::new(&path, DICTATION_VAD).unwrap();
        (dir, vad)
    }

    /// `src/testdata/<name>`: speech by Piper's Thorsten voice (CC0), starting 0.5 s in.
    fn speech(name: &str) -> Vec<f32> {
        crate::audio::read_wav_16k(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src/testdata").join(name)).unwrap()
    }

    const ONSET: u64 = SAMPLE_RATE as u64 / 2;

    #[test]
    fn vad_finds_no_speech_in_silence() {
        let (_dir, mut vad) = dictation_vad();
        vad.accept(&vec![0.0; SAMPLE_RATE as usize * 2]);
        vad.flush();
        assert!(!vad.speaking());
        assert!(vad.pop().is_none());
    }

    /// Audio that piled up (the model loading as a session starts, a decode running) reaches
    /// the detector in one call: the utterance in it still starts where the speech does.
    /// `speech-de.wav`: "Bitte schreib einen Test." (1.1 s), then 0.8 s of silence.
    #[test]
    fn speech_that_arrives_at_once_keeps_its_first_words() {
        let (_dir, mut vad) = dictation_vad();
        let audio = speech("speech-de.wav");
        // The silence and the first second of speech at once, then 20 ms at a time.
        let batch = (ONSET + SAMPLE_RATE as u64) as usize;
        vad.accept(&audio[..batch]);
        for c in audio[batch..].chunks(320) {
            vad.accept(c);
        }
        vad.flush();
        let (start, samples) = vad.pop().expect("an utterance");
        let late = (start as f32 - ONSET as f32) / SAMPLE_RATE as f32;
        assert!(late <= 0.1, "the utterance starts {late:.2} s after the speech: its first words are lost");
        assert!(samples.len() >= SAMPLE_RATE as usize, "{} samples", samples.len());
        assert!(vad.pop().is_none());
    }

    /// Lab measurement, not part of the suite: hotwords on a real model. `TF_HOTWORDS_BENCH=<dir>`
    /// holds `model/` (Parakeet TDT 0.6B v3 with `bpe.vocab`), `samples/<name>.wav` with
    /// `<name>.txt` (what was said, written as it should come out) and optionally `<name>.terms`
    /// (vocabulary terms it holds, one per line), and `<list>.txt` term lists (best first). Each
    /// configuration of `TF_HOTWORDS_CONFIGS` (`;`-separated: `greedy`, `beam:<paths>`,
    /// `hw:<paths>:<score>:<list>`) decodes every sample: decode time, word error rate (lower
    /// case, identifiers split into words), the terms that came out verbatim, and list phrases
    /// that came out though not said. Writes `<dir>/results.json`.
    ///
    /// `cargo test -p tf-dictation --features engine --release --lib -- --ignored hotword_bench --nocapture`
    #[test]
    #[ignore = "needs a model and recordings (lab)"]
    fn hotword_bench() {
        let dir = std::path::PathBuf::from(std::env::var("TF_HOTWORDS_BENCH").expect("TF_HOTWORDS_BENCH=<dir>"));
        let configs = std::env::var("TF_HOTWORDS_CONFIGS").unwrap_or_else(|_| "greedy;beam:4;hw:4:1.5:hotwords".into());
        let model = crate::catalog::find("parakeet-tdt-0.6b-v3").unwrap();
        let mut samples: Vec<(String, Vec<f32>, String, Vec<String>)> = std::fs::read_dir(dir.join("samples"))
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "wav"))
            .map(|p| {
                let read = |ext: &str| std::fs::read_to_string(p.with_extension(ext)).unwrap_or_default();
                let terms = read("terms").lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_owned).collect();
                (p.file_stem().unwrap().to_string_lossy().into_owned(), crate::audio::read_wav_16k(&p).unwrap(), read("txt").trim().to_owned(), terms)
            })
            .collect();
        samples.sort_by(|a, b| a.0.cmp(&b.0));
        let audio_secs: f64 = samples.iter().map(|s| s.1.len() as f64 / f64::from(SAMPLE_RATE)).sum();
        let mut report = Vec::new();
        for config in configs.split(';').map(str::trim).filter(|c| !c.is_empty()) {
            let parts: Vec<&str> = config.split(':').collect();
            let (search, list) = match parts[0] {
                "greedy" => (Search::Greedy, None),
                "beam" => (Search::Hotwords { paths: parts[1].parse().unwrap(), score: 1.5 }, None),
                "hw" => (Search::Hotwords { paths: parts[1].parse().unwrap(), score: parts[2].parse().unwrap() }, Some(parts[3])),
                other => panic!("unknown configuration {other}"),
            };
            let phrases = list.map(|l| {
                let terms: Vec<String> = std::fs::read_to_string(dir.join(format!("{l}.txt"))).unwrap().lines().map(str::to_owned).collect();
                crate::hotwords::phrases(&terms)
            });
            let encoded = phrases.as_ref().map(|p| CString::new(p.join("/")).unwrap());
            let t0 = std::time::Instant::now();
            let rec = Recognizer::load(model, &dir.join("model"), None, crate::threads(), search).unwrap();
            let load_ms = t0.elapsed().as_millis();
            // Warm-up (onnxruntime's first run allocates).
            rec.decode(&samples[0].1, encoded.as_deref());
            let (mut decode_secs, mut errors, mut words, mut hits, mut wanted, mut false_hits) = (0f64, 0usize, 0usize, 0usize, 0usize, 0usize);
            let mut rows = Vec::new();
            for (name, audio, said, terms) in &samples {
                let t = std::time::Instant::now();
                let heard = rec.decode(audio, encoded.as_deref());
                let secs = t.elapsed().as_secs_f64();
                decode_secs += secs;
                let (e, n) = word_errors(said, &heard);
                errors += e;
                words += n;
                let got: Vec<&String> = terms.iter().filter(|t| heard.contains(t.as_str())).collect();
                hits += got.len();
                wanted += terms.len();
                let inserted: Vec<&String> = phrases.iter().flatten().filter(|p| heard.contains(p.as_str()) && !said.contains(p.as_str())).collect();
                false_hits += inserted.len();
                println!("{config:>18} {name:<14} {:>5} ms  {e}/{n}  terms {}/{}  {heard}", (secs * 1000.0) as u64, got.len(), terms.len());
                if !inserted.is_empty() {
                    println!("{:>18} {:<14} inserted {inserted:?}", "", "");
                }
                rows.push(serde_json::json!({"sample": name, "ms": (secs * 1000.0).round(), "heard": heard, "said": said, "errors": e, "words": n, "terms": got, "inserted": inserted}));
            }
            let summary = serde_json::json!({
                "config": config, "loadMs": load_ms, "rtf": decode_secs / audio_secs, "decodeMs": (decode_secs * 1000.0).round(),
                "wer": errors as f64 / words.max(1) as f64, "termRecall": hits as f64 / wanted.max(1) as f64, "termsWanted": wanted,
                "falseInsertions": false_hits, "phrases": phrases.as_ref().map_or(0, Vec::len), "samples": rows,
            });
            println!(
                "== {config}: load {load_ms} ms, decode {:.0} ms for {audio_secs:.1} s (RTF {:.3}), WER {:.1} %, terms {hits}/{wanted}, inserted {false_hits}",
                decode_secs * 1000.0,
                decode_secs / audio_secs,
                100.0 * errors as f64 / words.max(1) as f64
            );
            report.push(summary);
        }
        std::fs::write(dir.join("results.json"), serde_json::to_vec_pretty(&report).unwrap()).unwrap();
    }

    /// Lab measurement: the decode time of two configurations (`TF_HOTWORDS_PAIR=<a>;<b>`, as for
    /// [`hotword_bench`]) loaded side by side, each sample decoded by both in turn, three rounds:
    /// a busy machine slows both alike. Prints each sample's fastest time per configuration.
    #[test]
    #[ignore = "needs a model and recordings (lab)"]
    fn hotword_timing() {
        let dir = std::path::PathBuf::from(std::env::var("TF_HOTWORDS_BENCH").expect("TF_HOTWORDS_BENCH=<dir>"));
        let pair = std::env::var("TF_HOTWORDS_PAIR").unwrap_or_else(|_| "greedy;hw:4:1.5:hotwords".into());
        let model = crate::catalog::find("parakeet-tdt-0.6b-v3").unwrap();
        let load = |config: &str| {
            let parts: Vec<&str> = config.split(':').collect();
            let (search, list) = match parts[0] {
                "greedy" => (Search::Greedy, None),
                "beam" => (Search::Hotwords { paths: parts[1].parse().unwrap(), score: 1.5 }, None),
                _ => (Search::Hotwords { paths: parts[1].parse().unwrap(), score: parts[2].parse().unwrap() }, Some(parts[3])),
            };
            let hotwords = list.map(|l| {
                let terms: Vec<String> = std::fs::read_to_string(dir.join(format!("{l}.txt"))).unwrap().lines().map(str::to_owned).collect();
                CString::new(crate::hotwords::encode(&terms).unwrap()).unwrap()
            });
            (Recognizer::load(model, &dir.join("model"), None, crate::threads(), search).unwrap(), hotwords)
        };
        let configs: Vec<&str> = pair.split(';').collect();
        let recs: Vec<_> = configs.iter().map(|c| load(c)).collect();
        let mut wavs: Vec<_> = std::fs::read_dir(dir.join("samples")).unwrap().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "wav")).collect();
        wavs.sort();
        let mut totals = vec![0f64; recs.len()];
        let mut audio = 0f64;
        for p in &wavs {
            let samples = crate::audio::read_wav_16k(p).unwrap();
            audio += samples.len() as f64 / f64::from(SAMPLE_RATE);
            let mut best = vec![f64::MAX; recs.len()];
            for _ in 0..3 {
                for (i, (rec, hw)) in recs.iter().enumerate() {
                    let t = std::time::Instant::now();
                    rec.decode(&samples, hw.as_deref());
                    best[i] = best[i].min(t.elapsed().as_secs_f64());
                }
            }
            for (t, b) in totals.iter_mut().zip(&best) {
                *t += b;
            }
            println!("{:<28} {}", p.file_stem().unwrap().to_string_lossy(), best.iter().map(|b| format!("{:>6.0} ms", b * 1000.0)).collect::<Vec<_>>().join(" "));
        }
        for (c, t) in configs.iter().zip(&totals) {
            println!("== {c}: {:.0} ms for {audio:.1} s of speech (RTF {:.3}, {:.0} ms a sample)", t * 1000.0, t / audio, t * 1000.0 / wavs.len() as f64);
        }
    }

    /// Word errors of `heard` against `said` and the words said: lower case, identifiers split into
    /// their words (`fetchUserById` = "fetch user by id"), punctuation dropped.
    fn word_errors(said: &str, heard: &str) -> (usize, usize) {
        let words = |s: &str| -> Vec<String> {
            let mut out = String::new();
            let mut prev_lower = false;
            for c in s.chars() {
                if c.is_uppercase() && prev_lower {
                    out.push(' ');
                }
                prev_lower = c.is_lowercase() || c.is_ascii_digit();
                out.extend(if c.is_alphanumeric() { c.to_lowercase().collect::<Vec<_>>() } else { vec![' '] });
            }
            out.split_whitespace().map(str::to_owned).collect()
        };
        let (a, b) = (words(said), words(heard));
        let mut row: Vec<usize> = (0..=b.len()).collect();
        for (i, wa) in a.iter().enumerate() {
            let mut prev = row[0];
            row[0] = i + 1;
            for (j, wb) in b.iter().enumerate() {
                let cur = row[j + 1];
                row[j + 1] = (prev + usize::from(wa != wb)).min(row[j] + 1).min(cur + 1);
                prev = cur;
            }
        }
        (row[b.len()], a.len())
    }

    /// Silero hears this "Öffne" only 0.2 s in; the utterance still starts before it.
    /// `soft-start-de.wav`: "Öffne die Datei." (0.84 s), then 0.8 s of silence.
    #[test]
    fn an_utterance_keeps_its_soft_start() {
        let (_dir, mut vad) = dictation_vad();
        for c in speech("soft-start-de.wav").chunks(320) {
            vad.accept(c);
        }
        vad.flush();
        let (start, samples) = vad.pop().expect("an utterance");
        let late = (start as f32 - ONSET as f32) / SAMPLE_RATE as f32;
        assert!(late <= 0.0, "the utterance starts {late:.2} s after its first sound");
        assert!(start + samples.len() as u64 >= ONSET + SAMPLE_RATE as u64 * 8 / 10, "it ends at sample {}", start + samples.len() as u64);
        assert!(vad.pop().is_none());
    }
}
