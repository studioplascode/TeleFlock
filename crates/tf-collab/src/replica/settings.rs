//! A `write` to omp's settings (`cfg://task/perCallModel`, omp ≥ 18.12): a change of a setting, not
//! a file.

use serde_json::Value;
use tf_proto::SettingChange;

use super::util::{clip, non_empty, s};

const SCHEME: &str = "cfg://";
/// Longest value a row carries.
const VALUE_MAX: usize = 2000;

/// The change a `write` call with `args` asks for, its URL read as omp's `parseCfgUrl` reads it: the
/// scheme in any case, query and fragment ignored, `/` and `.` both separate segments, a trailing
/// `save` writes it to the settings file. None when the call writes something else.
pub fn setting_write(args: &Value) -> Option<SettingChange> {
    let url = s(args, "path").or_else(|| s(args, "file_path"))?.trim();
    let rest = url.get(SCHEME.len()..).filter(|_| url.get(..SCHEME.len()).is_some_and(|x| x.eq_ignore_ascii_case(SCHEME)))?;
    let rest = rest.split(['?', '#']).next().unwrap_or_default();
    let mut segments: Vec<&str> = rest.split(['/', '.']).filter(|x| !x.is_empty()).collect();
    let saved = segments.len() > 1 && segments.last() == Some(&"save");
    if saved {
        segments.pop();
    }
    if segments.is_empty() {
        return None;
    }
    let value = match args.get("content") {
        Some(Value::String(text)) => text.clone(),
        None | Some(Value::Null) => String::new(),
        Some(v) => v.to_string(),
    };
    Some(SettingChange { path: segments.join("."), previous: None, value, outcome: None, saved, effective: None, preset: None })
}

/// The change call `name` makes, with what omp says became of it (`details.cfg`) once it is over.
pub(super) fn change(name: &str, args: &Value, details: Option<&Value>) -> Option<SettingChange> {
    let asked = setting_write(args).filter(|_| name == "write")?;
    let Some(told) = details.and_then(|d| d.get("cfg")).filter(|c| c.is_object()) else {
        return Some(SettingChange { value: clip(&asked.value, VALUE_MAX), ..asked });
    };
    let text = |key: &str| non_empty(told, key).map(|v| clip(v, VALUE_MAX));
    let preset = text("presetEdit");
    // omp ≥ 19.8 keeps a save of model roles the user changed in this session with the session.
    let for_session = told.get("sessionEdit") == Some(&Value::Bool(true));
    Some(SettingChange {
        path: text("path").unwrap_or(asked.path),
        previous: text("previous"),
        value: text("value").unwrap_or_else(|| clip(&asked.value, VALUE_MAX)),
        outcome: text("outcome"),
        saved: asked.saved && preset.is_none() && !for_session,
        effective: text("effective"),
        preset,
    })
}
