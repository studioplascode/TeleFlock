//! omp's rules on a host (`rules.*`, architecture §3.43, tf-hostd `ops/rules`; hosts ≥ 0.10.0).
//!
//! A rule is a Markdown file with optional YAML frontmatter that omp sessions load (omp's rules
//! capability). omp reads them from its own folders, which are also where omp's `/omfg` saves the
//! rules it forges from a complaint: `<agent dir>/rules/*.{md,mdc}` (every session on the host,
//! "Global") and `<project>/.omp/rules/*.{md,mdc}` (sessions started in that folder), plus the
//! sticky `RULES.md` files, `.agent(s)/rules` folders, plugins' rule folders and the rules built
//! into omp. TeleFlock manages the files of the two `rules` folders (create, edit, rename,
//! duplicate, delete) and switches any rule off and on the way omp's `/extensions` dashboard does
//! (`disabledExtensions: rule:<name>`); the others are shown with their source, read-only.
//!
//! **How a session uses a rule** ([`RuleApplies`], omp's `bucketRules`): a trigger (`condition`
//! regexes, `astCondition` ast-grep patterns, a `question` the judge model answers) that omp's
//! TTSR accepts makes it a stream rule, injected when the agent's output matches; else
//! `alwaysApply: true` puts its text in every system prompt; else a `description` lists it in the
//! system prompt for the agent to read (`rule://<name>`) when it fits. `globs` narrow a trigger to
//! matching files and are shown beside a listed rule.
//!
//! **Changes** carry the content hash of the file they replace ([`RuleFile::hash`]): a file that
//! changed since it was listed answers `conflict`, so two devices never overwrite each other.
//! Running sessions get file changes through omp's `/reload keep` (`/reload-plugins` before omp 19.7.1; [`McpReload`]); switches
//! reach them through omp's own config watcher.

use crate::{InstallScope, McpReload};

wire_enum! {
    /// How sessions use a rule (omp's buckets, in omp's order).
    pub enum RuleApplies {
        /// A trigger omp's TTSR accepts: injected into the stream when the agent's output matches
        /// (`condition`, `astCondition`) or the judge says yes (`question`).
        Trigger,
        /// `alwaysApply: true`: its whole text is in every system prompt.
        Always,
        /// A `description`: listed in the system prompt (with its `globs`); the agent reads it when
        /// the task fits.
        OnRequest,
        /// None of these: no session ever sees it.
        Never,
    }
}

wire_enum! {
    /// Why a rule is off.
    pub enum RuleOff {
        /// omp's `disabledExtensions` lists `rule:<name>` (the switch; every rule of that name).
        Switch,
        /// omp's `ttsr.disabledRules` lists its name.
        DisabledRules,
        /// A rule built into omp while omp's `ttsr.builtinRules` is off.
        Builtin,
        /// `enabled: false` in its own frontmatter: omp skips the file.
        File,
    }
}

wire_struct! {
    /// A rule file TeleFlock may change: in omp's user rules folder or the project's `.omp/rules`.
    pub struct RuleFile {
        pub at: InstallScope,
        /// The file as written (frontmatter and body).
        pub text: String,
        /// SHA-256 of the file's bytes (lowercase hex): `expectedHash` of a change.
        pub hash: String,
    }
}

wire_struct! {
    /// A rule omp sessions load (or would, if it were on), or a file in a managed rules folder omp
    /// skips. Fields as omp reads them from the frontmatter.
    pub struct RuleInfo {
        /// The name sessions know it by (`rule://<name>`): the file name without `.md` / `.mdc`;
        /// `RULES` / `RULES@project` for a sticky `RULES.md`.
        pub name: String,
        pub description: Option<String>,
        pub applies: RuleApplies,
        #[serde(default)]
        pub always_apply: bool,
        #[serde(default)]
        pub globs: Vec<String>,
        /// Regexes that trigger it (`condition`; a glob-like token became `scope` entries).
        #[serde(default)]
        pub condition: Vec<String>,
        /// ast-grep patterns that trigger it (edit / write output only).
        #[serde(default)]
        pub ast_condition: Vec<String>,
        /// The yes/no question omp's judge model answers about each finished output.
        pub question: Option<String>,
        /// The streams a trigger watches (`text`, `thinking`, `tool`, `tool:edit(*.ts)`, …);
        /// empty: prose and tool calls.
        #[serde(default)]
        pub scope: Vec<String>,
        /// Agent-name globs it applies to (`main` = the top-level session); empty: every agent.
        #[serde(default)]
        pub agents: Vec<String>,
        /// `never`, `prose-only`, `tool-only` or `always` (else omp's `ttsr.interruptMode`).
        pub interrupt_mode: Option<String>,
        /// `once`, `after-gap` or `always` (else omp's `ttsr.repeatMode`).
        pub repeat_mode: Option<String>,
        /// omp's provider: `native` (omp's folders and `RULES.md`), `agents` (`.agent(s)/rules`),
        /// `omp-plugins`, `claude-plugins`, `builtin-defaults` (built into omp), …
        pub provider: String,
        /// The provider's display name (`OMP`, `Agent Dirs (.agent/.agents)`, …).
        pub provider_name: String,
        /// `user` or `project`.
        pub level: String,
        /// The file (absolute); a built-in rule's is `builtin-defaults:<name>.md`.
        pub path: String,
        /// The plugin that supplies it.
        pub plugin: Option<String>,
        /// Sessions use it: nothing switches it off.
        pub enabled: bool,
        /// Why it is off (with `enabled: false`).
        pub off: Option<RuleOff>,
        /// A same-named rule omp prefers hides this one (that rule's path): omp loads one rule per name.
        pub shadowed_by: Option<String>,
        /// What keeps omp from using it as written: an empty body, a trigger TTSR can't use, …
        pub problem: Option<String>,
        /// Its text as sessions get it (frontmatter stripped), at most 64 KiB.
        pub body: String,
        /// Present when TeleFlock may change the file (a regular file in a managed rules folder).
        pub file: Option<RuleFile>,
    }
}

wire_struct! {
    /// A file omp loads as context with every session there (`AGENTS.md`, `CLAUDE.md`, …): shown
    /// read-only beside the rules.
    pub struct RuleContextFile {
        pub path: String,
        /// `user` or `project`.
        pub level: String,
        pub provider_name: String,
        /// Bytes.
        pub size: u64,
    }
}

wire_struct! {
    pub struct RuleList {
        /// omp's rules for sessions in `cwd` (without one: in no project): rules switched off and
        /// rules a same-named one hides included, then files in the managed folders omp skips.
        pub rules: Vec<RuleInfo>,
        /// The project folder the list is for (absent: no project).
        pub cwd: Option<String>,
        /// Where `at: user` rules live (`<agent dir>/rules`).
        pub user_dir: String,
        /// Where `at: project` rules live (`<cwd>/.omp/rules`).
        pub project_dir: Option<String>,
        /// omp's `ttsr.enabled`: triggers fire.
        pub ttsr_enabled: bool,
        /// omp's `ttsr.builtinRules`: the rules built into omp load.
        pub builtin_rules: bool,
        /// omp's `memory.backend` (`off`, `local`, …) and `autolearn.enabled`: omp's other ways to
        /// remember (absent: this omp has none).
        pub memory_backend: Option<String>,
        pub autolearn: Option<bool>,
        #[serde(default)]
        pub context_files: Vec<RuleContextFile>,
        /// omp's discovery warnings.
        #[serde(default)]
        pub warnings: Vec<String>,
        pub omp_version: Option<String>,
    }
}

wire_struct! {
    pub struct RulesListParams {
        /// Project folder (absolute): the rules a session started there loads. Absent: no project.
        pub cwd: Option<String>,
    }
}

wire_struct! {
    /// Creates, replaces or renames a rule file.
    pub struct RuleSaveParams {
        pub at: InstallScope,
        /// The project folder (absolute; `at: project`), and the list to answer with.
        pub cwd: Option<String>,
        /// The rule's name: its file name without `.md`.
        pub name: String,
        /// The whole file: frontmatter and body.
        pub text: String,
        /// The hash of the file this replaces (`RuleFile.hash`). Absent: a new rule
        /// (`already_exists` when the name is taken).
        pub expected_hash: Option<String>,
        /// Renaming: the rule's current name; `expectedHash` is that file's.
        pub from: Option<String>,
    }
}

wire_struct! {
    pub struct RuleRemoveParams {
        pub at: InstallScope,
        pub cwd: Option<String>,
        pub name: String,
        /// The hash of the file as listed (`conflict` when it changed since).
        pub expected_hash: String,
    }
}

wire_struct! {
    /// Switches every rule of a name off or on (omp's `disabledExtensions: rule:<name>`;
    /// switching on also drops the name from `ttsr.disabledRules`).
    pub struct RuleEnableParams {
        pub name: String,
        pub enabled: bool,
        /// The list to answer with.
        pub cwd: Option<String>,
    }
}

wire_struct! {
    /// Switches the rules built into omp on or off (omp's `ttsr.builtinRules`).
    pub struct RuleBuiltinParams {
        pub enabled: bool,
        pub cwd: Option<String>,
    }
}

wire_struct! {
    /// Answer of every change: the list after it and what reached running sessions.
    pub struct RulesChanged {
        pub list: RuleList,
        pub reload: McpReload,
        /// What changed, one line each ("Saved use-pnpm").
        #[serde(default)]
        pub changes: Vec<String>,
        /// When the change reaches running sessions.
        pub note: Option<String>,
        /// What omp says about the saved rule (it never applies, a trigger it can't use, …).
        #[serde(default)]
        pub warnings: Vec<String>,
    }
}
