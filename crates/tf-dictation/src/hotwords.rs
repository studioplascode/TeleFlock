//! Hotwords: the words a dictation is likely to hold (the flock vocabulary: the target agent's
//! files and identifiers, agent, branch and host names), for a model that can be biased towards
//! them while it decodes. sherpa-onnx's modified beam search over a NeMo transducer with its BPE
//! vocabulary (Parakeet) boosts the token sequences of the phrases a stream was created with
//! (`SherpaOnnxCreateOfflineStreamWithHotwords`); the other models ignore the list.
//!
//! sherpa-onnx reads the stream's phrases as lines (`/` separates them), words split at
//! whitespace, and treats a word starting with `:` as the phrase's score (`std::stof`, which
//! throws on anything else and so ends the process): [`encode`] passes only words of letters,
//! digits and `. _ - +`, a path's last part only.

/// At most this many phrases go to the engine (the best first).
pub const MAX: usize = 300;
/// Longer phrases (a sentence, a hash) are left out.
const MAX_CHARS: usize = 40;
const MAX_WORDS: usize = 3;

/// The phrases of `terms` (best first) a model can be biased towards, deduplicated, at most
/// [`MAX`]: what sherpa-onnx can encode of each, and only terms speech recognition gets wrong
/// on its own (identifiers, file names, names), not plain words it already writes right.
pub fn phrases(terms: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for term in terms {
        let Some(p) = phrase(term) else { continue };
        if !out.contains(&p) {
            out.push(p);
            if out.len() == MAX {
                break;
            }
        }
    }
    out
}

/// sherpa-onnx's per-stream hotwords for `terms`: their [`phrases`] joined with `/`; `None` when
/// none is left.
pub fn encode(terms: &[String]) -> Option<String> {
    let p = phrases(terms);
    (!p.is_empty()).then(|| p.join("/"))
}

/// One term as a phrase sherpa-onnx can take, or `None`.
fn phrase(term: &str) -> Option<String> {
    let t = term.trim();
    // A path: its file name (the directories are mostly plain words: `src`, `features`).
    let t = t.rsplit(['/', '\\']).next().unwrap_or(t);
    let cleaned: String = t.chars().map(|c| if c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | '+') { c } else { ' ' }).collect();
    let words: Vec<&str> = cleaned.split_whitespace().map(|w| w.trim_matches(['.', '-', '_', '+'])).filter(|w| !w.is_empty()).collect();
    if words.is_empty() || words.len() > MAX_WORDS {
        return None;
    }
    let p = words.join(" ");
    if p.chars().count() > MAX_CHARS || !words.iter().any(|w| distinctive(w)) {
        return None;
    }
    Some(p)
}

/// A word a speech model is unlikely to write right by itself: an identifier (`fetchUserById`,
/// `ai_pool`, `tf-hostd`, `v0.10`), a file name, an acronym (`NX809J`, `BITRON`) or a name; not a
/// plain lowercase word, nor a short capitalised one (`Fix`, `Test`).
fn distinctive(word: &str) -> bool {
    let mut chars = word.chars();
    let Some(first) = chars.next() else { return false };
    let rest: Vec<char> = chars.collect();
    if rest.is_empty() {
        return false;
    }
    let separator = word.contains(['.', '_', '-', '+']);
    let digit = word.chars().any(|c| c.is_ascii_digit());
    let inner_upper = rest.iter().any(|c| c.is_uppercase());
    let letters = word.chars().filter(|c| c.is_alphabetic()).count();
    separator || digit || inner_upper || (first.is_uppercase() && letters >= 5)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn terms(t: &[&str]) -> Vec<String> {
        t.iter().map(|s| (*s).to_owned()).collect()
    }

    /// What reaches sherpa-onnx can't crash it (a word starting with `:` is read as a score) nor
    /// split a phrase (`/` separates them), and a path gives its file name.
    #[test]
    fn phrases_are_safe_for_the_engine() {
        let got = phrases(&terms(&["src/auth/middleware.ts", "C:\\Users\\aron\\notes.md", ":wq", "fetchUserById()", "#4711-fix", "std::stof", "a/b:2.0"]));
        assert_eq!(got, ["middleware.ts", "notes.md", "fetchUserById", "4711-fix", "b 2.0"]);
        for p in &got {
            assert!(!p.contains('/') && !p.contains('\n'), "{p}");
            assert!(p.split_whitespace().all(|w| !w.starts_with(':')), "{p}");
        }
    }

    /// Plain words the model writes right anyway are left out; identifiers, file names, acronyms
    /// and names stay, in the caller's order, once each.
    #[test]
    fn only_distinctive_terms_bias_the_model() {
        let got = phrases(&terms(&["main", "notes", "Fix", "fetchUserById", "tf-hostd", "ai_pool.rs", "NX809J", "BITRON", "Rambler", "Test", "teleflock", "fetchUserById", "v2"]));
        assert_eq!(got, ["fetchUserById", "tf-hostd", "ai_pool.rs", "NX809J", "BITRON", "Rambler", "v2"]);
    }

    #[test]
    fn long_phrases_and_sentences_are_left_out() {
        let got = phrases(&terms(&["Fix the login bug in Safari", "0123456789abcdef0123456789abcdef0123456789", "Rambler Fix"]));
        assert_eq!(got, ["Rambler Fix"]);
    }

    #[test]
    fn at_most_max_phrases_go_to_the_engine() {
        let many: Vec<String> = (0..MAX + 50).map(|i| format!("term{i}")).collect();
        let got = phrases(&many);
        assert_eq!(got.len(), MAX);
        assert_eq!(got[0], "term0");
        assert_eq!(encode(&[]), None);
        assert_eq!(encode(&terms(&["main", "tf-hostd", "Rambler"])).as_deref(), Some("tf-hostd/Rambler"));
    }
}
