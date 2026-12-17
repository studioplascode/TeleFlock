use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use tf_proto::InstallScope;

use super::files::{self, Change};
use super::*;

/// A stand-in omp (a shell script) that answers the helper protocol with `result`, keeping a copy of
/// the request as `<answer file>.req`.
fn fake_omp(dir: &Path, result: &str) -> PathBuf {
    let p = dir.join("omp");
    crate::test_exe::write_exe(
        &p,
        format!(
            "#!/bin/sh\ncase \"$*\" in *-e*teleflock-plugins.ts*)\n  cp \"$TF_PLUGINS_IN\" \"$TF_PLUGINS_OUT.req\"; rm -f \"$TF_PLUGINS_IN\"\n  printf '{{\"t\":\"hello\",\"ompVersion\":\"19.7.0\"}}\\n' >> \"$TF_PLUGINS_OUT\"\n  cat <<'EOF' >> \"$TF_PLUGINS_OUT\"\n{result}\nEOF\n  exit 0;;\nesac\nexit 1\n"
        ),
    );
    p
}

fn at(dir: &Path, omp: PathBuf) -> Rules {
    Rules {
        helper: HelperEnv {
            spec: &plugins::HELPER,
            omp: Some(omp),
            ext_dir: dir.join("ext"),
            run_dir: dir.join("run"),
            agent_dir: None,
            slots: Slots::new(2, 1),
        },
        agent_dir: dir.join("agent"),
        neutral: dir.join("neutral"),
    }
}

/// The request the fake helper read.
fn request_copy(dir: &Path) -> Value {
    let copy = std::fs::read_dir(dir.join("run"))
        .unwrap()
        .filter_map(|e| e.ok())
        .find(|e| e.file_name().to_string_lossy().ends_with(".req"))
        .unwrap();
    serde_json::from_str(&std::fs::read_to_string(copy.path()).unwrap()).unwrap()
}

/// A rule row as the helper answers it.
fn row(name: &str, level: &str, provider: &str, path: &Path) -> Value {
    json!({"name": name, "applies": "onRequest", "description": "d", "provider": provider, "providerName": provider, "level": level, "path": path, "enabled": true, "body": "b"})
}

fn mode(p: &Path) -> u32 {
    std::fs::metadata(p).unwrap().permissions().mode() & 0o777
}

/// Temporary files a write left behind in `dir`.
fn leftovers(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".tmp"))
        .collect()
}

#[tokio::test]
async fn lists_are_omps_with_the_text_and_hash_of_the_files_tf_hostd_may_change() {
    let td = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(td.path()).unwrap();
    let user = root.join("agent/rules");
    let project = root.join("proj");
    let proj_rules = project.join(".omp/rules");
    std::fs::create_dir_all(&user).unwrap();
    std::fs::create_dir_all(&proj_rules).unwrap();
    std::fs::create_dir_all(root.join("elsewhere")).unwrap();
    let pnpm = "---\ndescription: \"pnpm, not npm\"\nalwaysApply: true\n---\n\nUse pnpm.\n";
    std::fs::write(user.join("use-pnpm.md"), pnpm).unwrap();
    std::fs::write(
        proj_rules.join("testing.mdc"),
        "Run the tests with --filter web.",
    )
    .unwrap();
    std::fs::write(root.join("elsewhere/linked.md"), "x").unwrap();
    std::os::unix::fs::symlink(root.join("elsewhere/linked.md"), user.join("linked.md")).unwrap();
    std::fs::write(root.join("agent/RULES.md"), "Always.").unwrap();
    let rows = [
        row("use-pnpm", "user", "native", &user.join("use-pnpm.md")),
        row(
            "testing",
            "project",
            "native",
            &proj_rules.join("testing.mdc"),
        ),
        row("linked", "user", "native", &user.join("linked.md")),
        row("RULES", "user", "native", &root.join("agent/RULES.md")),
        row(
            "ts-no-any",
            "user",
            "builtin-defaults",
            Path::new("builtin-defaults:ts-no-any.md"),
        ),
        // A row named unlike its file is no file tf-hostd changes.
        row("other", "user", "native", &user.join("use-pnpm.md")),
    ];
    let answer = json!({"t": "result", "rules": rows, "ttsrEnabled": true, "builtinRules": true, "contextFiles": [], "warnings": []});
    let rules = at(&root, fake_omp(&root, &answer.to_string()));
    let list = rules.list(Some(&project)).await.unwrap();

    let by = |n: &str| list.rules.iter().find(|r| r.name == n).unwrap();
    let f = by("use-pnpm")
        .file
        .clone()
        .expect("a user rule file is editable");
    assert_eq!(
        (f.at, f.text.as_str(), f.hash.as_str()),
        (
            InstallScope::User,
            pnpm,
            files::hash_of(pnpm.as_bytes()).as_str()
        )
    );
    assert_eq!(
        by("testing").file.as_ref().map(|f| f.at),
        Some(InstallScope::Project),
        "an .mdc in the project's folder"
    );
    assert!(
        by("linked").file.is_none(),
        "a link is never written through"
    );
    assert_eq!(
        by("linked").problem.as_deref(),
        Some("A link to another file: edit the file it points to.")
    );
    for name in ["RULES", "ts-no-any", "other"] {
        assert!(by(name).file.is_none(), "{name} is read-only");
    }
    assert_eq!(list.user_dir, user.to_string_lossy());
    assert_eq!(list.project_dir.as_deref(), proj_rules.to_str());
    assert_eq!(
        (list.cwd.as_deref(), list.omp_version.as_deref()),
        (project.to_str(), Some("19.7.0"))
    );

    let req = request_copy(&root);
    assert_eq!(
        (
            req["op"].as_str(),
            req["agentDir"].as_str(),
            req["project"].as_bool()
        ),
        (Some("rules"), root.join("agent").to_str(), Some(true))
    );
    assert_eq!(
        req["dirs"],
        json!([{"dir": user, "level": "user"}, {"dir": proj_rules, "level": "project"}])
    );
}

#[test]
fn changes_compare_the_hash_and_replace_files_whole() {
    let td = tempfile::tempdir().unwrap();
    let dir = td.path().join("agent/rules");
    let v1 = "---\ndescription: \"pnpm\"\n---\n\nUse pnpm.";
    assert_eq!(
        files::apply(&dir, InstallScope::User, "use-pnpm", v1, Change::Create).unwrap(),
        "Created use-pnpm"
    );
    let file = dir.join("use-pnpm.md");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), v1);
    assert_eq!(
        (mode(&file), mode(&dir)),
        (0o600, 0o700),
        "omp's agent folder: owner-only"
    );
    assert_eq!(
        files::apply(
            &dir,
            InstallScope::User,
            "use-pnpm",
            "again",
            Change::Create
        )
        .unwrap_err()
        .code,
        "already_exists"
    );

    // Another device saved in between: its hash is not the one this edit started from.
    let stale = files::hash_of(b"what the app read before");
    assert_eq!(
        files::apply(
            &dir,
            InstallScope::User,
            "use-pnpm",
            "mine",
            Change::Edit(&stale)
        )
        .unwrap_err()
        .code,
        "conflict"
    );
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        v1,
        "a conflict leaves the file alone"
    );

    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o640)).unwrap();
    let h1 = files::hash_of(v1.as_bytes());
    assert_eq!(
        files::apply(
            &dir,
            InstallScope::User,
            "use-pnpm",
            "v2",
            Change::Edit(&h1)
        )
        .unwrap(),
        "Saved use-pnpm"
    );
    assert_eq!(
        (
            std::fs::read_to_string(&file).unwrap().as_str(),
            mode(&file)
        ),
        ("v2", 0o640),
        "an edit keeps the file's permissions"
    );

    // A rename keeps a Cursor-style `.mdc`, and never replaces another rule.
    std::fs::write(dir.join("cursor.mdc"), "c").unwrap();
    let hc = files::hash_of(b"c");
    let rename = Change::Rename {
        from: "cursor",
        hash: &hc,
    };
    assert_eq!(
        files::apply(&dir, InstallScope::User, "use-pnpm", "c2", rename)
            .unwrap_err()
            .code,
        "already_exists"
    );
    assert_eq!(
        files::apply(&dir, InstallScope::User, "cursor-2", "c2", rename).unwrap(),
        "Renamed cursor to cursor-2"
    );
    assert!(!dir.join("cursor.mdc").exists());
    assert_eq!(
        std::fs::read_to_string(dir.join("cursor-2.mdc")).unwrap(),
        "c2"
    );

    assert_eq!(
        files::delete(&dir, "cursor-2", &stale).unwrap_err().code,
        "conflict"
    );
    files::delete(&dir, "cursor-2", &files::hash_of(b"c2")).unwrap();
    assert!(!dir.join("cursor-2.mdc").exists());
    assert_eq!(
        files::delete(&dir, "cursor-2", &hc).unwrap_err().code,
        "not_found"
    );
    assert!(
        leftovers(&dir).is_empty(),
        "no temporary file stays behind: {:?}",
        leftovers(&dir)
    );

    // A project's rules folder is meant to be committed: the default permissions.
    let proj = td.path().join("proj/.omp/rules");
    files::apply(&proj, InstallScope::Project, "testing", "t", Change::Create).unwrap();
    std::fs::write(proj.join("probe"), "").unwrap();
    assert_eq!(
        mode(&proj.join("testing.md")),
        mode(&proj.join("probe")) & 0o644,
        "readable as any file the user creates there"
    );
}

#[test]
fn links_and_names_never_lead_outside_the_folder() {
    let td = tempfile::tempdir().unwrap();
    let dir = td.path().join("rules");
    std::fs::create_dir_all(&dir).unwrap();
    let target = td.path().join("dotfiles.md");
    std::fs::write(&target, "mine").unwrap();
    std::os::unix::fs::symlink(&target, dir.join("linked.md")).unwrap();
    let h = files::hash_of(b"mine");
    assert_eq!(
        files::apply(
            &dir,
            InstallScope::User,
            "linked",
            "theirs",
            Change::Edit(&h)
        )
        .unwrap_err()
        .code,
        "invalid_params"
    );
    assert_eq!(
        files::delete(&dir, "linked", &h).unwrap_err().code,
        "invalid_params"
    );
    assert_eq!(
        std::fs::read_to_string(&target).unwrap(),
        "mine",
        "the link's target is untouched"
    );
    assert!(
        std::fs::symlink_metadata(dir.join("linked.md"))
            .unwrap()
            .file_type()
            .is_symlink()
    );

    for bad in [
        "../evil",
        "a/b",
        "a\\b",
        "use-pnpm.md",
        "x.MDC",
        "RULES",
        "con",
        "NUL.x",
        ".hidden",
        "-flag",
        "trailing.",
        "",
        &"x".repeat(81),
    ] {
        assert_eq!(
            Change::of(bad, None, None).unwrap_err().code,
            "invalid_params",
            "new name {bad:?}"
        );
    }
    for good in ["use-pnpm", "ts_no_any", "rs.lazylock", "A1", "_x"] {
        assert_eq!(
            Change::of(good, None, None).unwrap(),
            Change::Create,
            "new name {good:?}"
        );
    }
    // A file that is there may have any plain name (omp loads `My rule.md` as `My rule`), never a path.
    assert_eq!(
        Change::of("My rule", Some("h"), None).unwrap(),
        Change::Edit("h")
    );
    for bad in ["../x", "a/b", ".x", "c:x"] {
        assert_eq!(
            Change::of(bad, Some("h"), None).unwrap_err().code,
            "invalid_params",
            "existing name {bad:?}"
        );
        assert_eq!(
            Change::of("ok", Some("h"), Some(bad)).unwrap_err().code,
            "invalid_params",
            "renamed from {bad:?}"
        );
    }
    assert_eq!(
        Change::of("new", None, Some("old")).unwrap_err().code,
        "invalid_params",
        "a rename needs the old file's hash"
    );
    assert_eq!(
        Change::of("same", Some("h"), Some("same")).unwrap(),
        Change::Edit("h")
    );

    let agent = td.path().join("agent");
    assert_eq!(
        files::dir_of(&agent, InstallScope::User, None).unwrap(),
        agent.join("rules")
    );
    assert_eq!(
        files::dir_of(&agent, InstallScope::Project, None)
            .unwrap_err()
            .code,
        "invalid_params"
    );
    let home = std::fs::canonicalize(crate::paths::home_dir()).unwrap();
    assert_eq!(
        files::dir_of(&agent, InstallScope::Project, Some(&home))
            .unwrap_err()
            .code,
        "invalid_params",
        "~/.omp is omp's own folder"
    );
    assert_eq!(
        files::dir_of(&agent, InstallScope::Project, Some(td.path())).unwrap(),
        td.path().join(".omp/rules")
    );
}

#[test]
fn switches_edit_omps_lists() {
    let cur = vec![json!("rule:a"), json!("skill:a")];
    assert_eq!(
        switched(&cur, "b", false).unwrap(),
        vec![json!("rule:a"), json!("skill:a"), json!("rule:b")]
    );
    assert!(switched(&cur, "a", false).is_none(), "already off");
    assert_eq!(
        switched(&cur, "a", true).unwrap(),
        vec![json!("skill:a")],
        "a skill of the same name stays off"
    );
    assert!(switched(&cur, "b", true).is_none(), "already on");
    let named = vec![json!(" ts-no-any "), json!("rs-lazylock")];
    assert_eq!(
        without_name(&named, "ts-no-any").unwrap(),
        vec![json!("rs-lazylock")],
        "omp trims ttsr.disabledRules entries"
    );
    assert!(without_name(&named, "go-ioutil").is_none());
}
