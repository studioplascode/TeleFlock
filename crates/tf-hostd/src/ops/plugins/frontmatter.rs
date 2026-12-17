//! The SKILL.md frontmatter fields omp loads a skill by (`name`, `description`, `enabled`), read
//! the way omp reads them (`parseFrontmatter` in `@oh-my-pi/pi-utils`, called by discovery's
//! `scanSkillsFromDir`): a leading byte-order mark goes (Bun decodes text that way), CRLF and CR
//! become LF, HTML comments in front of the opening `---` go, the block runs to the first line that
//! starts with `---`, HTML comments in it go, tabs count as two spaces.
//!
//! The block is YAML; omp parses it with Bun's YAML and falls back to `key: value` lines when that
//! fails. This reads the top-level scalars a SKILL.md uses: plain ones (several lines too),
//! single- and double-quoted ones, literal and folded block scalars. Collections are told apart from
//! text, not read. A value omp would only get through its line fallback (an unclosed quote, text
//! starting with `[`) is read as that fallback reads it: the text as written.

use std::sync::LazyLock;

use regex::Regex;

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Value {
    Text(String),
    Bool(bool),
    /// A number as written (`42`, `1.5`).
    Number(String),
    Null,
    /// A sequence or a mapping.
    Other,
}

/// The block's top-level keys in order.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Frontmatter(Vec<(String, Value)>);

impl Frontmatter {
    /// A key's value; a key given twice counts with its last value (omp's line fallback, which a
    /// YAML file with a repeated key ends up in).
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v)
    }
}

/// The frontmatter of a SKILL.md; `None` when it has none (then omp loads no skill from it: it
/// has no description).
pub(super) fn parse(text: &str) -> Option<Frontmatter> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text = strip_leading_comments(&text);
    if !text.starts_with("---") {
        return None;
    }
    let end = text[3..].find("\n---").map(|i| i + 3)?;
    // JS `slice(4, end)`: everything after the opening `---` and the one character following it.
    let start = 3 + text[3..].chars().next().map_or(0, char::len_utf8);
    let raw = if start <= end { &text[start..end] } else { "" };
    let block = COMMENT.replace_all(raw, "").replace('\t', "  ");
    Some(read_block(&block))
}

static COMMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<!--.*?-->").expect("comment pattern"));
static NUMBER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$")
        .expect("number pattern")
});

/// omp's `stripLeadingHtmlComments`: comments before the opening `---` go, and the whitespace up to
/// it; a file without frontmatter after them stays as it is.
fn strip_leading_comments(s: &str) -> &str {
    let mut rest = s;
    let mut any = false;
    while let Some(after) = rest.trim_start().strip_prefix("<!--") {
        let Some(end) = after.find("-->") else { break };
        rest = &after[end + 3..];
        any = true;
    }
    let rest = rest.trim_start();
    if any && rest.starts_with("---") {
        rest
    } else {
        s
    }
}

fn read_block(block: &str) -> Frontmatter {
    let lines: Vec<&str> = block.split('\n').collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        i += 1;
        // Indented lines belong to the key before them; a line starting a sequence makes the block
        // a list, which omp reads as no frontmatter fields.
        if line.trim().is_empty() || line.starts_with(' ') || line.starts_with('#') {
            continue;
        }
        let Some((key, rest)) = key_line(line) else { continue };
        let from = i;
        while i < lines.len() && (lines[i].trim().is_empty() || lines[i].starts_with(' ')) {
            i += 1;
        }
        out.push((key, value(rest, &lines[from..i])));
    }
    Frontmatter(out)
}

/// `key: rest` (plain or quoted key; the colon followed by a space or the line's end).
fn key_line(line: &str) -> Option<(String, &str)> {
    if line.starts_with('"') || line.starts_with('\'') {
        let (key, end) = quoted(line, line.starts_with('"'))?;
        let rest = line[end..].trim_start().strip_prefix(':')?;
        return (rest.is_empty() || rest.starts_with(' ')).then(|| (key, rest.trim_start()));
    }
    if line == "-" || line.starts_with("- ") {
        return None;
    }
    let bytes = line.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'#' && i > 0 && bytes[i - 1] == b' ' {
            return None;
        }
        if b == b':' && (i + 1 == bytes.len() || bytes[i + 1] == b' ') {
            let key = line[..i].trim_end();
            return (!key.is_empty()).then(|| (key.to_string(), line[i + 1..].trim_start()));
        }
    }
    None
}

/// A key's value: what follows its colon, and the indented (or blank) lines after it.
fn value(rest: &str, cont: &[&str]) -> Value {
    let mut rest = rest.trim_end();
    // Tags and anchors (`!!str`, `&a`) qualify the value that follows them.
    while rest.starts_with('!') || rest.starts_with('&') {
        rest = rest.find(' ').map_or("", |sp| rest[sp..].trim_start());
    }
    match rest.chars().next() {
        Some('*') => Value::Other,
        Some(q @ ('"' | '\'')) => {
            let all = std::iter::once(rest).chain(cont.iter().copied()).collect::<Vec<_>>().join("\n");
            match quoted(&all, q == '"') {
                Some((s, _)) => Value::Text(s),
                None => Value::Text(rest.to_string()),
            }
        }
        Some('|' | '>') => block_scalar(rest, cont),
        Some(open @ ('[' | '{')) => {
            let close = if open == '[' { ']' } else { '}' };
            let last = cont.iter().rev().map(|l| l.trim()).find(|l| !l.is_empty()).unwrap_or(rest);
            if strip_comment(last).trim_end().ends_with(close) {
                Value::Other
            } else {
                Value::Text(rest.to_string())
            }
        }
        None | Some('#') => nested(cont),
        Some(_) => plain(rest, cont),
    }
}

/// A value on the lines below its key: a collection, a plain scalar, or nothing.
fn nested(cont: &[&str]) -> Value {
    let Some(first) = cont.iter().map(|l| l.trim()).find(|l| !l.is_empty() && !l.starts_with('#')) else { return Value::Null };
    if first == "-" || first.starts_with("- ") || key_line(first).is_some() {
        return Value::Other;
    }
    // A plain scalar starting on the next line (a lone word keeps its type: `enabled:\n  false`).
    let rest: Vec<&str> = cont.iter().skip_while(|l| l.trim().is_empty() || l.trim().starts_with('#')).skip(1).copied().collect();
    plain(first, &rest)
}

/// ` # comment` cut off a plain scalar.
fn strip_comment(s: &str) -> &str {
    let bytes = s.as_bytes();
    for i in 1..bytes.len() {
        if bytes[i] == b'#' && (bytes[i - 1] == b' ' || bytes[i - 1] == b'\t') {
            return &s[..i];
        }
    }
    s
}

/// A plain scalar: its first line, then continuation lines folded into it (one line break: a space;
/// blank lines: line breaks). A comment, or a line that reads as another key (invalid YAML that omp
/// reads line by line), ends it.
fn plain(first: &str, cont: &[&str]) -> Value {
    let head = strip_comment(first).trim_end();
    let mut text = head.to_string();
    let mut more = false;
    if head.len() == first.len() {
        let mut blanks = 0;
        for line in cont {
            let t = line.trim();
            if t.is_empty() {
                blanks += 1;
                continue;
            }
            if t.starts_with('#') || key_line(t).is_some() {
                break;
            }
            let cut = strip_comment(t).trim_end();
            if blanks == 0 {
                text.push(' ');
            } else {
                text.push_str(&"\n".repeat(blanks));
            }
            blanks = 0;
            text.push_str(cut);
            more = true;
            if cut.len() != t.len() {
                break;
            }
        }
    }
    if more {
        return Value::Text(text);
    }
    match text.as_str() {
        "" | "~" | "null" | "Null" | "NULL" => Value::Null,
        "true" | "True" | "TRUE" => Value::Bool(true),
        "false" | "False" | "FALSE" => Value::Bool(false),
        s if NUMBER.is_match(s) => Value::Number(text),
        _ => Value::Text(text),
    }
}

/// A quoted scalar at the start of `src`: its value and the byte index after the closing quote;
/// `None` when it isn't closed (or a double-quoted escape is invalid). Line breaks inside fold like
/// YAML's: one becomes a space, blank lines become line breaks, the indentation around them goes.
fn quoted(src: &str, double: bool) -> Option<(String, usize)> {
    let quote = if double { '"' } else { '\'' };
    let mut out = String::new();
    let mut chars = src.char_indices().peekable();
    chars.next()?;
    while let Some((i, c)) = chars.next() {
        if c == quote {
            if !double && chars.peek().is_some_and(|&(_, n)| n == '\'') {
                chars.next();
                out.push('\'');
                continue;
            }
            return Some((out, i + 1));
        }
        if double && c == '\\' {
            let (_, e) = chars.next()?;
            let simple = match e {
                '0' => Some('\0'),
                'a' => Some('\u{7}'),
                'b' => Some('\u{8}'),
                't' | '\t' => Some('\t'),
                'n' => Some('\n'),
                'v' => Some('\u{b}'),
                'f' => Some('\u{c}'),
                'r' => Some('\r'),
                'e' => Some('\u{1b}'),
                ' ' => Some(' '),
                '"' => Some('"'),
                '/' => Some('/'),
                '\\' => Some('\\'),
                'N' => Some('\u{85}'),
                '_' => Some('\u{a0}'),
                'L' => Some('\u{2028}'),
                'P' => Some('\u{2029}'),
                _ => None,
            };
            if let Some(s) = simple {
                out.push(s);
                continue;
            }
            match e {
                'x' | 'u' | 'U' => {
                    let digits = match e {
                        'x' => 2,
                        'u' => 4,
                        _ => 8,
                    };
                    let mut code = 0u32;
                    for _ in 0..digits {
                        code = code.checked_mul(16)?.checked_add(chars.next()?.1.to_digit(16)?)?;
                    }
                    out.push(char::from_u32(code)?);
                }
                // An escaped line break joins the lines without a space.
                '\n' => {
                    while chars.peek().is_some_and(|&(_, n)| n == ' ') {
                        chars.next();
                    }
                }
                _ => return None,
            }
            continue;
        }
        if c == '\n' {
            while out.ends_with(' ') {
                out.pop();
            }
            let mut breaks = 0;
            loop {
                while chars.peek().is_some_and(|&(_, n)| n == ' ') {
                    chars.next();
                }
                if chars.peek().is_some_and(|&(_, n)| n == '\n') {
                    chars.next();
                    breaks += 1;
                } else {
                    break;
                }
            }
            if breaks == 0 {
                out.push(' ');
            } else {
                out.push_str(&"\n".repeat(breaks));
            }
            continue;
        }
        out.push(c);
    }
    None
}

#[derive(Clone, Copy, PartialEq)]
enum Chomp {
    Clip,
    Strip,
    Keep,
}

/// A literal (`|`) or folded (`>`) block scalar: its indicators (chomping `-` / `+`, an explicit
/// indentation `1`–`9`) and the indented lines below.
fn block_scalar(header: &str, cont: &[&str]) -> Value {
    let literal = header.starts_with('|');
    let mut chomp = Chomp::Clip;
    let mut explicit = None;
    for c in header[1..].chars() {
        match c {
            '-' => chomp = Chomp::Strip,
            '+' => chomp = Chomp::Keep,
            '1'..='9' => explicit = c.to_digit(10).map(|d| d as usize),
            _ => break,
        }
    }
    let indent_of = |l: &str| l.len() - l.trim_start_matches(' ').len();
    let indent = explicit.unwrap_or_else(|| cont.iter().find(|l| !l.trim().is_empty()).map_or(0, |l| indent_of(l)));
    let mut lines: Vec<&str> = Vec::new();
    for l in cont {
        if l.trim().is_empty() {
            lines.push(l.get(indent..).unwrap_or(""));
        } else if indent_of(l) >= indent && indent > 0 {
            lines.push(&l[indent..]);
        } else {
            break;
        }
    }
    let end = lines.iter().rposition(|l| !l.trim().is_empty()).map_or(0, |i| i + 1);
    let trailing = lines.len() - end;
    let body = &lines[..end];
    let mut text = if literal { body.join("\n") } else { fold(body) };
    match chomp {
        Chomp::Strip => {}
        Chomp::Clip => {
            if end > 0 {
                text.push('\n');
            }
        }
        Chomp::Keep => {
            if end > 0 {
                text.push('\n');
            }
            text.push_str(&"\n".repeat(trailing));
        }
    }
    Value::Text(text)
}

/// YAML's folding of a `>` scalar: a single line break between two lines that aren't indented
/// further becomes a space, blank lines become line breaks, more-indented lines keep theirs.
fn fold(lines: &[&str]) -> String {
    let mut out = String::new();
    let mut prev: Option<bool> = None;
    let mut blanks = 0;
    for l in lines {
        if l.trim().is_empty() {
            blanks += 1;
            continue;
        }
        let more = l.starts_with(' ');
        match prev {
            None => out.push_str(&"\n".repeat(blanks)),
            Some(false) if !more => {
                if blanks == 0 {
                    out.push(' ');
                } else {
                    out.push_str(&"\n".repeat(blanks));
                }
            }
            Some(_) => out.push_str(&"\n".repeat(blanks + 1)),
        }
        out.push_str(l);
        prev = Some(more);
        blanks = 0;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(v: Option<&Value>) -> Option<&str> {
        match v {
            Some(Value::Text(s)) => Some(s),
            _ => None,
        }
    }

    #[test]
    fn plain_fields_and_types() {
        let fm = parse("---\nname: pdf\ndescription: Fill in PDF forms: text, tables # the usual\nenabled: false\nversion: 1.2\n---\n# PDF\n").unwrap();
        assert_eq!(text(fm.get("name")), Some("pdf"));
        assert_eq!(text(fm.get("description")), Some("Fill in PDF forms: text, tables"), "omp's repair keeps `: ` in a plain scalar; ` #` starts a comment");
        assert_eq!(fm.get("enabled"), Some(&Value::Bool(false)));
        assert_eq!(fm.get("version"), Some(&Value::Number("1.2".into())));
        assert_eq!(fm.get("missing"), None);
    }

    #[test]
    fn crlf_bom_and_leading_comments() {
        let fm = parse("\u{feff}<!-- generated -->\r\n---\r\nname: docx\r\ndescription: Word files\r\n---\r\nbody").unwrap();
        assert_eq!((text(fm.get("name")), text(fm.get("description"))), (Some("docx"), Some("Word files")));
        assert!(parse("# Title\n\nno frontmatter\n").is_none());
        assert!(parse("---\nname: x\nno closing line").is_none());
        assert_eq!(parse("---\n---\nbody").unwrap(), Frontmatter::default(), "an empty block has no fields");
    }

    #[test]
    fn multi_line_and_quoted_scalars() {
        let fm = parse(concat!(
            "---\n",
            "name: \"xlsx\"\n",
            "description: Create and edit\n  spreadsheets with formulas\n\n  and charts\n",
            "license: 'It''s proprietary'\n",
            "note: \"tab\\there \\u00e9 and\n  a folded line\"\n",
            "---\n"
        ))
        .unwrap();
        assert_eq!(text(fm.get("name")), Some("xlsx"));
        assert_eq!(text(fm.get("description")), Some("Create and edit spreadsheets with formulas\nand charts"));
        assert_eq!(text(fm.get("license")), Some("It's proprietary"));
        assert_eq!(text(fm.get("note")), Some("tab\there é and a folded line"));
    }

    #[test]
    fn block_scalars() {
        let fm = parse("---\nname: pptx\ndescription: >-\n  Slides: build\n  and edit decks.\n\n  Second paragraph.\nusage: |\n  line one\n    indented\n\n---\n").unwrap();
        assert_eq!(text(fm.get("description")), Some("Slides: build and edit decks.\nSecond paragraph."));
        assert_eq!(text(fm.get("usage")), Some("line one\n  indented\n"));
        let keep = parse("---\nd: |+\n  a\n\n---\n").unwrap();
        assert_eq!(text(keep.get("d")), Some("a\n\n"));
    }

    #[test]
    fn collections_and_odd_values() {
        let fm = parse("---\nname: a\nmetadata:\n  version: \"1.0\"\nallowed-tools:\n  - Read\nkeywords: [pdf, forms]\ndescription: [draft] Fill forms\nempty:\n---\n").unwrap();
        assert_eq!(fm.get("metadata"), Some(&Value::Other));
        assert_eq!(fm.get("allowed-tools"), Some(&Value::Other));
        assert_eq!(fm.get("keywords"), Some(&Value::Other));
        assert_eq!(text(fm.get("description")), Some("[draft] Fill forms"), "not a flow sequence: omp's line fallback keeps the text");
        assert_eq!(fm.get("empty"), Some(&Value::Null));
        // A tab-indented continuation (omp turns tabs into spaces) and a repeated key (the last wins).
        let fm = parse("---\ndescription: first\ndescription: Second\n\tline\n---\n").unwrap();
        assert_eq!(text(fm.get("description")), Some("Second line"));
        // A list document has no fields; an unclosed quote is read as written.
        assert_eq!(parse("---\n- name: a\n---\n").unwrap(), Frontmatter::default());
        assert_eq!(text(parse("---\ndescription: \"unclosed\n---\n").unwrap().get("description")), Some("\"unclosed"));
    }

    #[test]
    fn invalid_continuations_end_like_omps_line_fallback() {
        let fm = parse("---\ndescription: Fill PDFs\n  license: MIT\nname: pdf\n---\n").unwrap();
        assert_eq!((text(fm.get("description")), text(fm.get("name"))), (Some("Fill PDFs"), Some("pdf")));
    }
}
