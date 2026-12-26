//! Small shared helpers.

use tf_proto::Millis;

/// Epoch milliseconds now.
pub fn now_ms() -> Millis {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as Millis)
        .unwrap_or(0)
}

/// Host-local calendar day (`YYYY-MM-DD`) of an epoch-ms timestamp.
pub fn local_day(at: Millis) -> String {
    use chrono::TimeZone;
    match chrono::Local.timestamp_millis_opt(at) {
        chrono::LocalResult::Single(t) | chrono::LocalResult::Ambiguous(t, _) => t.format("%Y-%m-%d").to_string(),
        chrono::LocalResult::None => String::new(),
    }
}

/// Truncates to at most `max` chars (on a char boundary), appending `…` when cut.
pub fn clip(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// A character readers can't see, or that reorders what follows it (Trojan Source): the format
/// characters (Unicode Cf: bidirectional controls, zero-width characters, the soft hyphen, the
/// format marks of Arabic and other scripts), characters that show as nothing (the combining
/// grapheme joiner, the Hangul fillers, Khmer's inherent vowels), variation selectors (Mongolian's,
/// U+FE00–FE0F and U+E0100–E01EF: a run of them after a character can carry hidden bytes) and tag
/// characters. The one list of them: what quoted text folds or drops, what a shown name may not
/// hold.
pub fn invisible(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{034F}'
            | '\u{0600}'..='\u{0605}'
            | '\u{061C}'
            | '\u{06DD}'
            | '\u{070F}'
            | '\u{0890}'..='\u{0891}'
            | '\u{08E2}'
            | '\u{115F}'..='\u{1160}'
            | '\u{17B4}'..='\u{17B5}'
            | '\u{180B}'..='\u{180F}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206F}'
            | '\u{3164}'
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{FEFF}'
            | '\u{FFA0}'
            | '\u{FFF9}'..='\u{FFFB}'
            | '\u{110BD}'
            | '\u{110CD}'
            | '\u{13430}'..='\u{1343F}'
            | '\u{1BCA0}'..='\u{1BCA3}'
            | '\u{1D173}'..='\u{1D17A}'
            | '\u{E0000}'..='\u{E007F}'
            | '\u{E0100}'..='\u{E01EF}'
    )
}

/// A lookalike of `<` or `>` that a reader (or a model) may take for one: the fullwidth `＜` `＞`
/// and the small `﹤` `﹥`. Quoted text escapes them as it escapes `<` and `>`.
pub fn angle_lookalike(c: char) -> bool {
    matches!(c, '\u{FF1C}' | '\u{FF1E}' | '\u{FE64}' | '\u{FE65}')
}

/// `12.3 MB`.
pub fn bytes(n: u64) -> String {
    const UNITS: [&str; 4] = ["KB", "MB", "GB", "TB"];
    if n < 1024 {
        return format!("{n} B");
    }
    let mut v = n as f64 / 1024.0;
    let mut u = 0;
    while v >= 1024.0 && u < UNITS.len() - 1 {
        v /= 1024.0;
        u += 1;
    }
    if v >= 100.0 { format!("{v:.0} {}", UNITS[u]) } else { format!("{v:.1} {}", UNITS[u]) }
}

/// Short random-ish id (time + counter), unique within the process.
pub fn new_id(prefix: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}{:x}{:04x}", now_ms(), n & 0xffff)
}

/// What a folder holds, by the first entry listing it gives.
#[derive(Debug)]
pub(crate) enum Occupancy {
    Filled,
    Empty,
    /// Reading an entry failed (an I/O error while listing): it says nothing either way.
    Unreadable(std::io::Error),
}

/// [`Occupancy`] of a folder's entries (`std::fs::read_dir`): filled only by an entry that was read.
pub(crate) fn occupancy<T>(mut entries: impl Iterator<Item = std::io::Result<T>>) -> Occupancy {
    match entries.next() {
        Some(Ok(_)) => Occupancy::Filled,
        Some(Err(e)) => Occupancy::Unreadable(e),
        None => Occupancy::Empty,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_counts_chars() {
        assert_eq!(clip("  hello  ", 10), "hello");
        assert_eq!(clip("héllo wörld", 6), "héllo…");
    }

    /// Every character that shows as nothing or reorders the text is on the list; letters, marks
    /// that show, spaces and emoji are not.
    #[test]
    fn invisible_characters_are_one_list() {
        let hidden = [
            '\u{00AD}', '\u{034F}', '\u{061C}', '\u{115F}', '\u{1160}', '\u{17B4}', '\u{17B5}', '\u{180B}', '\u{180E}', '\u{180F}', '\u{200B}', '\u{200D}',
            '\u{200F}', '\u{202A}', '\u{202E}', '\u{2060}', '\u{2066}', '\u{2069}', '\u{3164}', '\u{FE00}', '\u{FE0F}', '\u{FEFF}', '\u{FFA0}', '\u{FFF9}',
            '\u{E0001}', '\u{E0041}', '\u{E007F}', '\u{E0100}', '\u{E01EF}',
        ];
        for c in hidden {
            assert!(invisible(c), "U+{:04X}", c as u32);
        }
        for c in ['a', 'é', '\u{0301}', ' ', '\u{3000}', '中', '❤', '\u{1F600}', '<', '＜'] {
            assert!(!invisible(c), "U+{:04X}", c as u32);
        }
        assert!(['＜', '＞', '﹤', '﹥'].into_iter().all(angle_lookalike) && !angle_lookalike('<') && !angle_lookalike('‹'));
    }

    #[test]
    fn sizes_in_words() {
        assert_eq!([bytes(100), bytes(1536), bytes(300 << 20)], ["100 B", "1.5 KB", "300 MB"]);
    }

    #[test]
    fn ids_unique() {
        assert_ne!(new_id("n"), new_id("n"));
    }

    #[test]
    fn only_an_entry_that_was_read_fills_a_folder() {
        assert!(matches!(occupancy([Ok::<(), std::io::Error>(())].into_iter()), Occupancy::Filled));
        assert!(matches!(occupancy(std::iter::empty::<std::io::Result<()>>()), Occupancy::Empty));
        let failed = occupancy([Err::<(), _>(std::io::Error::other("disk read failed"))].into_iter());
        assert!(matches!(&failed, Occupancy::Unreadable(e) if e.to_string() == "disk read failed"), "{failed:?}");
    }
}
