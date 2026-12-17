//! The part of the sherpa-onnx C API (`sherpa-onnx/c-api/c-api.h`, v2.0.1) this crate uses:
//! offline recognizers, the Silero voice activity detector and the version string. Layouts follow
//! the header field by field (every struct is passed by pointer and embeds the others by value).
//! Unset pointers are null and unset numbers 0: the library substitutes its defaults for both.
//!
//! Desktops link the library statically and call it directly. The Android app opens its shared
//! libraries at the first use instead ([`open`]): `libsherpa-onnx-c-api.so`, which needs
//! `libonnxruntime.so`, both in the APK next to the app's own library but not among its `NEEDED`
//! libraries, so a phone where they can't load still starts the app (`crate::load`). There the
//! functions below call through the table [`open`] filled; callers make sure it succeeded first
//! ([`usable`]).
#![allow(non_snake_case, dead_code)]

use std::os::raw::{c_char, c_float};

#[cfg(target_os = "android")]
use crate::load::LoadError;

#[repr(C)]
pub struct FeatureConfig {
    pub sample_rate: i32,
    pub feature_dim: i32,
}

#[repr(C)]
pub struct OfflineTransducerModelConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub joiner: *const c_char,
}

#[repr(C)]
pub struct OfflineParaformerModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineNemoEncDecCtcModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineWhisperModelConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub language: *const c_char,
    pub task: *const c_char,
    pub tail_paddings: i32,
    pub enable_token_timestamps: i32,
    pub enable_segment_timestamps: i32,
}

#[repr(C)]
pub struct OfflineCanaryModelConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub src_lang: *const c_char,
    pub tgt_lang: *const c_char,
    pub use_pnc: i32,
}

#[repr(C)]
pub struct OfflineCohereTranscribeModelConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub language: *const c_char,
    pub use_punct: i32,
    pub use_itn: i32,
}

#[repr(C)]
pub struct OfflineFireRedAsrModelConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
}

#[repr(C)]
pub struct OfflineFireRedAsrCtcModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineMoonshineModelConfig {
    pub preprocessor: *const c_char,
    pub encoder: *const c_char,
    pub uncached_decoder: *const c_char,
    pub cached_decoder: *const c_char,
    pub merged_decoder: *const c_char,
}

#[repr(C)]
pub struct OfflineTdnnModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineLMConfig {
    pub model: *const c_char,
    pub scale: c_float,
}

#[repr(C)]
pub struct OfflineSenseVoiceModelConfig {
    pub model: *const c_char,
    pub language: *const c_char,
    pub use_itn: i32,
}

#[repr(C)]
pub struct OfflineDolphinModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineZipformerCtcModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineWenetCtcModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineOmnilingualAsrCtcModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineFunASRNanoModelConfig {
    pub encoder_adaptor: *const c_char,
    pub llm: *const c_char,
    pub embedding: *const c_char,
    pub tokenizer: *const c_char,
    pub system_prompt: *const c_char,
    pub user_prompt: *const c_char,
    pub max_new_tokens: i32,
    pub temperature: c_float,
    pub top_p: c_float,
    pub seed: i32,
    pub language: *const c_char,
    pub itn: i32,
    pub hotwords: *const c_char,
}

#[repr(C)]
pub struct OfflineQwen3AsrModelConfig {
    pub conv_frontend: *const c_char,
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub tokenizer: *const c_char,
    pub max_total_len: i32,
    pub max_new_tokens: i32,
    pub temperature: c_float,
    pub top_p: c_float,
    pub seed: i32,
    pub hotwords: *const c_char,
}

#[repr(C)]
pub struct OfflineMedAsrCtcModelConfig {
    pub model: *const c_char,
}

#[repr(C)]
pub struct OfflineModelConfig {
    pub transducer: OfflineTransducerModelConfig,
    pub paraformer: OfflineParaformerModelConfig,
    pub nemo_ctc: OfflineNemoEncDecCtcModelConfig,
    pub whisper: OfflineWhisperModelConfig,
    pub tdnn: OfflineTdnnModelConfig,
    pub tokens: *const c_char,
    pub num_threads: i32,
    pub debug: i32,
    pub provider: *const c_char,
    pub model_type: *const c_char,
    pub modeling_unit: *const c_char,
    pub bpe_vocab: *const c_char,
    pub telespeech_ctc: *const c_char,
    pub sense_voice: OfflineSenseVoiceModelConfig,
    pub moonshine: OfflineMoonshineModelConfig,
    pub fire_red_asr: OfflineFireRedAsrModelConfig,
    pub dolphin: OfflineDolphinModelConfig,
    pub zipformer_ctc: OfflineZipformerCtcModelConfig,
    pub canary: OfflineCanaryModelConfig,
    pub wenet_ctc: OfflineWenetCtcModelConfig,
    pub omnilingual: OfflineOmnilingualAsrCtcModelConfig,
    pub medasr: OfflineMedAsrCtcModelConfig,
    pub funasr_nano: OfflineFunASRNanoModelConfig,
    pub fire_red_asr_ctc: OfflineFireRedAsrCtcModelConfig,
    pub qwen3_asr: OfflineQwen3AsrModelConfig,
    pub cohere_transcribe: OfflineCohereTranscribeModelConfig,
}

#[repr(C)]
pub struct HomophoneReplacerConfig {
    pub dict_dir: *const c_char,
    pub lexicon: *const c_char,
    pub rule_fsts: *const c_char,
}

#[repr(C)]
pub struct OfflineCtcFstDecoderConfig {
    pub graph: *const c_char,
    pub max_active: i32,
}

#[repr(C)]
pub struct OfflineRecognizerConfig {
    pub feat_config: FeatureConfig,
    pub model_config: OfflineModelConfig,
    pub lm_config: OfflineLMConfig,
    pub decoding_method: *const c_char,
    pub max_active_paths: i32,
    pub hotwords_file: *const c_char,
    pub hotwords_score: c_float,
    pub rule_fsts: *const c_char,
    pub rule_fars: *const c_char,
    pub blank_penalty: c_float,
    pub hr: HomophoneReplacerConfig,
    pub ctc_fst_decoder_config: OfflineCtcFstDecoderConfig,
}

#[repr(C)]
pub struct SileroVadModelConfig {
    pub model: *const c_char,
    pub threshold: c_float,
    pub min_silence_duration: c_float,
    pub min_speech_duration: c_float,
    pub window_size: i32,
    pub max_speech_duration: c_float,
}

#[repr(C)]
pub struct TenVadModelConfig {
    pub model: *const c_char,
    pub threshold: c_float,
    pub min_silence_duration: c_float,
    pub min_speech_duration: c_float,
    pub window_size: i32,
    pub max_speech_duration: c_float,
}

#[repr(C)]
pub struct VadModelConfig {
    pub silero_vad: SileroVadModelConfig,
    pub sample_rate: i32,
    pub num_threads: i32,
    pub provider: *const c_char,
    pub debug: i32,
    pub ten_vad: TenVadModelConfig,
}

#[repr(C)]
pub struct SpeechSegment {
    pub start: i64,
    pub samples: *mut c_float,
    pub n: i32,
}

/// Opaque handles.
#[repr(C)]
pub struct OfflineRecognizer {
    _private: [u8; 0],
}
#[repr(C)]
pub struct OfflineStream {
    _private: [u8; 0],
}
#[repr(C)]
pub struct VoiceActivityDetector {
    _private: [u8; 0],
}

/// Declares the C functions once: an `extern` block where the library is linked in, else a table
/// of function pointers looked up when [`open`] opens it, with a function of the same name and
/// signature calling through it.
macro_rules! c_api {
    ($( $(#[$doc:meta])* fn $name:ident($($arg:ident: $ty:ty),* $(,)?) $(-> $ret:ty)?; )*) => {
        #[cfg(not(target_os = "android"))]
        unsafe extern "C" {
            $( $(#[$doc])* pub fn $name($($arg: $ty),*) $(-> $ret)?; )*
        }

        /// The functions of the opened library.
        #[cfg(target_os = "android")]
        struct Api {
            $( $name: unsafe extern "C" fn($($ty),*) $(-> $ret)?, )*
        }

        #[cfg(target_os = "android")]
        impl Api {
            /// Looks every function up in the library `lib` (a `dlopen` handle).
            unsafe fn find(lib: *mut libc::c_void) -> Result<Self, LoadError> {
                // SAFETY: each symbol is the C API's function of that name, which has the declared
                // signature (c-api.h of the pinned version); a missing one is an error.
                Ok(Self {
                    $( $name: unsafe {
                        std::mem::transmute::<*mut libc::c_void, unsafe extern "C" fn($($ty),*) $(-> $ret)?>(symbol(lib, concat!(stringify!($name), "\0"))?)
                    }, )*
                })
            }
        }

        $(
            $(#[$doc])*
            #[cfg(target_os = "android")]
            pub unsafe fn $name($($arg: $ty),*) $(-> $ret)? {
                // SAFETY: as calling the C function itself; the table exists (`usable`).
                unsafe { (api().$name)($($arg),*) }
            }
        )*
    };
}

c_api! {
    fn SherpaOnnxGetVersionStr() -> *const c_char;

    fn SherpaOnnxCreateOfflineRecognizer(config: *const OfflineRecognizerConfig) -> *const OfflineRecognizer;
    fn SherpaOnnxDestroyOfflineRecognizer(recognizer: *const OfflineRecognizer);
    fn SherpaOnnxCreateOfflineStream(recognizer: *const OfflineRecognizer) -> *const OfflineStream;
    /// `hotwords`: phrases separated by `/` (encoded with the recognizer's `modeling_unit` and
    /// `bpe_vocab`); only for a recognizer created with `modified_beam_search` and both set.
    fn SherpaOnnxCreateOfflineStreamWithHotwords(recognizer: *const OfflineRecognizer, hotwords: *const c_char) -> *const OfflineStream;
    fn SherpaOnnxDestroyOfflineStream(stream: *const OfflineStream);
    fn SherpaOnnxAcceptWaveformOffline(stream: *const OfflineStream, sample_rate: i32, samples: *const c_float, n: i32);
    fn SherpaOnnxOfflineStreamSetOption(stream: *const OfflineStream, key: *const c_char, value: *const c_char);
    fn SherpaOnnxDecodeOfflineStream(recognizer: *const OfflineRecognizer, stream: *const OfflineStream);
    fn SherpaOnnxGetOfflineStreamResultAsJson(stream: *const OfflineStream) -> *const c_char;
    fn SherpaOnnxDestroyOfflineStreamResultJson(json: *const c_char);

    fn SherpaOnnxCreateVoiceActivityDetector(config: *const VadModelConfig, buffer_size_in_seconds: c_float) -> *const VoiceActivityDetector;
    fn SherpaOnnxDestroyVoiceActivityDetector(p: *const VoiceActivityDetector);
    fn SherpaOnnxVoiceActivityDetectorAcceptWaveform(p: *const VoiceActivityDetector, samples: *const c_float, n: i32);
    fn SherpaOnnxVoiceActivityDetectorEmpty(p: *const VoiceActivityDetector) -> i32;
    fn SherpaOnnxVoiceActivityDetectorDetected(p: *const VoiceActivityDetector) -> i32;
    fn SherpaOnnxVoiceActivityDetectorPop(p: *const VoiceActivityDetector);
    fn SherpaOnnxVoiceActivityDetectorClear(p: *const VoiceActivityDetector);
    fn SherpaOnnxVoiceActivityDetectorFront(p: *const VoiceActivityDetector) -> *const SpeechSegment;
    fn SherpaOnnxDestroySpeechSegment(p: *const SpeechSegment);
    fn SherpaOnnxVoiceActivityDetectorReset(p: *const VoiceActivityDetector);
    fn SherpaOnnxVoiceActivityDetectorFlush(p: *const VoiceActivityDetector);
}

/// The library the app opens (it brings `libonnxruntime.so` along as its own dependency).
#[cfg(target_os = "android")]
pub const LIBRARY: &str = "libsherpa-onnx-c-api.so";

/// The opened library's functions, or why it didn't open; set once per process.
#[cfg(target_os = "android")]
static API: std::sync::OnceLock<Result<Api, LoadError>> = std::sync::OnceLock::new();

/// Opens the engine's libraries the first time (others wait for it) and keeps the outcome for the
/// process: neither library is ever closed.
#[cfg(target_os = "android")]
pub fn open() -> Result<(), LoadError> {
    // SAFETY: the libraries are the pinned sherpa-onnx build the APK carries (`Api::find`).
    API.get_or_init(|| unsafe { open_library() }).as_ref().map(|_| ()).map_err(Clone::clone)
}

/// Whether the library was opened, and how that went; `None`: not tried in this process. Where it
/// is linked in: always opened.
pub fn opened() -> Option<Result<(), crate::load::LoadError>> {
    #[cfg(target_os = "android")]
    return API.get().map(|r| r.as_ref().map(|_| ()).map_err(Clone::clone));
    #[cfg(not(target_os = "android"))]
    Some(Ok(()))
}

/// Ok once the functions may be called: the library is linked in, or [`open`] succeeded.
pub fn usable() -> Result<(), crate::VoiceError> {
    match opened() {
        Some(Ok(())) => Ok(()),
        Some(Err(e)) => Err(crate::VoiceError::EngineUnavailable(e)),
        None => Err(crate::VoiceError::Other("the speech engine isn't loaded yet".into())),
    }
}

#[cfg(target_os = "android")]
fn api() -> &'static Api {
    match API.get() {
        Some(Ok(api)) => api,
        _ => panic!("tf-dictation: the speech engine was called before it was opened"),
    }
}

#[cfg(target_os = "android")]
unsafe fn open_library() -> Result<Api, LoadError> {
    let name = std::ffi::CString::new(LIBRARY).unwrap_or_default();
    // SAFETY: plain dlopen; the handle is never closed. RTLD_LOCAL: its symbols stay its own.
    let lib = unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
    if lib.is_null() {
        return Err(LoadError::Library(dl_error().unwrap_or_else(|| format!("{LIBRARY} didn't open"))));
    }
    // SAFETY: as documented on `Api::find`.
    unsafe { Api::find(lib) }
}

/// `name` (NUL-terminated) in `lib`.
#[cfg(target_os = "android")]
fn symbol(lib: *mut libc::c_void, name: &str) -> Result<*mut libc::c_void, LoadError> {
    // SAFETY: `name` ends with NUL (the macro appends it); dlsym only reads it.
    let p = unsafe { libc::dlsym(lib, name.as_ptr().cast()) };
    if p.is_null() { Err(LoadError::Symbol(name.trim_end_matches('\0').to_owned())) } else { Ok(p) }
}

/// The dynamic linker's last error.
#[cfg(target_os = "android")]
fn dl_error() -> Option<String> {
    // SAFETY: dlerror returns NULL or a NUL-terminated string valid until the next dl* call.
    let e = unsafe { libc::dlerror() };
    (!e.is_null()).then(|| unsafe { std::ffi::CStr::from_ptr(e) }.to_string_lossy().into_owned())
}
