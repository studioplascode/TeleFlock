//! `archive.rs` against archives made here: zip-slip, links, devices, bombs, collisions, where
//! skills are found, frontmatter, conflicts, scripts, replacing atomically, removal.

use std::io::{Cursor, Write as _};
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};

use tf_proto::{InstallScope, SkillInfo, SkillList};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use super::*;

enum E<'a> {
    File(&'a str, &'a [u8]),
    /// Marked executable (0755).
    Exec(&'a str, &'a [u8]),
    /// Stored uncompressed.
    Stored(&'a str, &'a [u8]),
    Dir(&'a str),
    Link(&'a str, &'a str),
    /// A file with these external attributes (unix mode in the high 16 bits).
    Attrs(&'a str, u32),
}

fn zip_of(entries: &[E]) -> Vec<u8> {
    let mut w = ZipWriter::new(Cursor::new(Vec::new()));
    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for e in entries {
        match e {
            E::File(n, b) => {
                w.start_file(*n, deflated.unix_permissions(0o644)).unwrap();
                w.write_all(b).unwrap();
            }
            E::Exec(n, b) => {
                w.start_file(*n, deflated.unix_permissions(0o755)).unwrap();
                w.write_all(b).unwrap();
            }
            E::Stored(n, b) => {
                w.start_file(*n, SimpleFileOptions::default().compression_method(CompressionMethod::Stored).unix_permissions(0o644)).unwrap();
                w.write_all(b).unwrap();
            }
            E::Dir(n) => w.add_directory(*n, SimpleFileOptions::default()).unwrap(),
            E::Link(n, t) => w.add_symlink(*n, *t, SimpleFileOptions::default()).unwrap(),
            E::Attrs(n, a) => {
                w.start_file(*n, deflated.external_attributes(*a)).unwrap();
                w.write_all(b"x").unwrap();
            }
        }
    }
    w.finish().unwrap().into_inner()
}

/// Where `name`'s central directory header starts.
fn cd_header(zip: &[u8], name: &str) -> usize {
    (0..zip.len() - 46)
        .find(|&i| {
            zip[i..i + 4] == *b"PK\x01\x02" && {
                let n = usize::from(u16::from_le_bytes([zip[i + 28], zip[i + 29]]));
                zip.get(i + 46..i + 46 + n) == Some(name.as_bytes())
            }
        })
        .expect("entry in the central directory")
}

fn md(name: &str, description: &str) -> String {
    format!("---\nname: {name}\ndescription: {description}\n---\n# {name}\n\nUse the references.\n")
}

struct Fixture {
    _td: tempfile::TempDir,
    root: PathBuf,
    /// The user's skills folder (not created).
    user: PathBuf,
}

fn fixture() -> Fixture {
    let td = tempfile::tempdir().unwrap();
    let root = td.path().to_path_buf();
    Fixture { user: root.join("agent").join("skills"), root, _td: td }
}

impl Fixture {
    fn archive(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let p = self.root.join(name);
        std::fs::write(&p, bytes).unwrap();
        p
    }

    fn job(&self, archive: &Path) -> Job {
        Job {
            archive: archive.to_path_buf(),
            name: archive.file_name().unwrap().to_string_lossy().into_owned(),
            sha256: "00".into(),
            scope: InstallScope::User,
            dir: self.user.clone(),
            names: None,
            replace: false,
            replacing: Default::default(),
            allow_scripts: true,
            limits: LIMITS,
        }
    }

    /// `job` replacing what `inspect` showed in the user's skills folder, as the app sends it.
    fn replacing(&self, archive: &Path) -> Job {
        let mut job = self.job(archive);
        job.replace = true;
        job.replacing = self.inspect(archive).unwrap().skills.into_iter().map(|s| (s.name, s.conflicts.into_iter().map(|c| c.path).collect())).collect();
        job
    }

    fn inspect(&self, archive: &Path) -> Result<SkillArchive, ApiError> {
        let name = archive.file_name().unwrap().to_string_lossy().into_owned();
        inspect_file(archive, &name, &[(InstallScope::User, self.user.clone())], &LIMITS)
    }

    /// Entries of the user's skills folder, dot folders (staging) included.
    fn listing(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&self.user).map_or_else(|_| vec![], |r| r.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect());
        names.sort();
        names
    }
}

fn code(r: Result<impl std::fmt::Debug, ApiError>) -> String {
    r.expect_err("refused").code
}

#[test]
fn a_dot_skill_with_references_and_a_script_installs_as_a_plain_folder() {
    let fx = fixture();
    let skill = md("pdf", "Fill in PDF forms");
    let bytes = zip_of(&[
        E::Dir("pdf/"),
        E::File("pdf/SKILL.md", skill.as_bytes()),
        E::File("pdf/references/forms.md", b"# Forms\n"),
        E::Exec("pdf/scripts/fill.py", b"#!/usr/bin/env python3\nprint('ok')\n"),
        E::Dir("pdf/assets/"),
        E::File("__MACOSX/pdf/._SKILL.md", b"junk"),
        E::File("pdf/.DS_Store", b"junk"),
    ]);
    let archive = fx.archive("pdf.skill", &bytes);
    let seen = fx.inspect(&archive).unwrap();
    assert_eq!(seen.skills.len(), 1);
    let s = &seen.skills[0];
    assert_eq!((s.root.as_str(), s.name.as_str(), s.description.as_str(), s.files, s.problem.as_deref()), ("pdf", "pdf", "Fill in PDF forms", 3, None));
    assert_eq!(s.scripts.iter().map(|f| (f.path.as_str(), f.executable)).collect::<Vec<_>>(), [("scripts/fill.py", true)]);
    assert!(s.conflicts.is_empty() && seen.left_out.is_empty());

    // Scripts are asked about first, in omp's listing format (the app's consent dialog reads it).
    let mut job = fx.job(&archive);
    job.allow_scripts = false;
    let e = install_file(&job).unwrap_err();
    assert_eq!((e.code.as_str(), e.message.as_str()), ("scripts_need_consent", "pdf ships scripts:\n  scripts/fill.py (executable)"));
    assert!(fx.listing().is_empty(), "nothing written before the consent");

    let placed = install_file(&fx.job(&archive)).unwrap();
    assert_eq!((placed[0].name.as_str(), placed[0].replaced, placed[0].files), ("pdf", false, 3));
    let dir = fx.user.join("pdf");
    assert_eq!(std::fs::read_to_string(dir.join("SKILL.md")).unwrap(), skill);
    assert_eq!(std::fs::read_to_string(dir.join("references/forms.md")).unwrap(), "# Forms\n");
    assert!(dir.join("assets").is_dir(), "an empty folder of the archive is kept");
    assert!(!dir.join(".DS_Store").exists() && !fx.user.join("__MACOSX").exists());
    let mode = |p: &str| std::fs::metadata(dir.join(p)).unwrap().permissions().mode();
    assert_ne!(mode("scripts/fill.py") & 0o111, 0, "executable where the archive says so");
    assert_eq!(mode("references/forms.md") & 0o111, 0);
    assert_eq!(fx.listing(), ["pdf"], "no staging folder left");
    let marker = uploaded(&dir).unwrap();
    assert_eq!(marker.archive, "pdf.skill");

    // Lists mark it; a hand-made skill next to it isn't.
    std::fs::create_dir_all(fx.user.join("notes")).unwrap();
    let info = |path: &Path| SkillInfo {
        name: "x".into(),
        description: "d".into(),
        path: path.join("SKILL.md").to_string_lossy().into_owned(),
        provider: "native".into(),
        provider_name: "OMP".into(),
        level: "user".into(),
        plugin: None,
        registry_id: None,
        enabled: true,
        hidden: false,
        uploaded: None,
    };
    let mut list: SkillList = serde_json::from_value(serde_json::json!({"skills": [], "registryUrl": "https://skills.omp.sh"})).unwrap();
    list.skills = vec![info(&dir), info(&fx.user.join("notes"))];
    mark_uploaded(&mut list);
    assert_eq!(list.skills[0].uploaded.as_ref().map(|u| u.archive.as_str()), Some("pdf.skill"));
    assert!(list.skills[1].uploaded.is_none());
    assert_eq!(list.archives, Some(true));
}

#[test]
fn skills_are_found_at_the_top_in_top_level_folders_or_inside_one_wrapper() {
    let fx = fixture();
    // The archive is the skill; its name from the frontmatter (CRLF), the folders inside are its files.
    let root = fx.archive("x.zip", &zip_of(&[E::File("SKILL.md", b"---\r\nname: docx\r\ndescription: Word files\r\n---\r\n"), E::File("other/SKILL.md", &[])]));
    let seen = fx.inspect(&root).unwrap();
    assert_eq!(seen.skills.iter().map(|s| (s.root.as_str(), s.name.as_str(), s.description.as_str(), s.files)).collect::<Vec<_>>(), [("", "docx", "Word files", 2)]);

    // Several top-level skill folders; a loose README stays out.
    let many = fx.archive("many.zip", &zip_of(&[E::File("README.md", b"hi"), E::File("pdf/SKILL.md", md("pdf", "PDFs").as_bytes()), E::File("xlsx/SKILL.md", md("xlsx", "Sheets").as_bytes())]));
    let seen = fx.inspect(&many).unwrap();
    assert_eq!(seen.skills.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["pdf", "xlsx"]);
    assert_eq!(seen.left_out, ["README.md"]);

    // One folder wrapping skill folders (a zipped folder of skills).
    let wrapped = fx.archive("team-skills.zip", &zip_of(&[E::File("team-skills/a/SKILL.md", md("alpha", "A").as_bytes()), E::File("team-skills/b/SKILL.md", md("beta", "B").as_bytes()), E::File("team-skills/b/ref.md", b"r")]));
    let seen = fx.inspect(&wrapped).unwrap();
    assert_eq!(seen.skills.iter().map(|s| (s.root.as_str(), s.name.as_str(), s.files)).collect::<Vec<_>>(), [("team-skills/a", "alpha", 1), ("team-skills/b", "beta", 2)]);
    install_file(&fx.job(&wrapped)).unwrap();
    assert_eq!(fx.listing(), ["alpha", "beta"]);
    assert!(fx.user.join("beta/ref.md").is_file());

    // Deeper than that, or nothing: no skill.
    let deep = fx.archive("deep.zip", &zip_of(&[E::File("repo/skills/pdf/SKILL.md", md("pdf", "PDFs").as_bytes()), E::File("repo/README.md", b"x")]));
    assert_eq!(code(fx.inspect(&deep)), "no_skill");
    assert_eq!(code(fx.inspect(&fx.archive("none.zip", &zip_of(&[E::File("notes.md", b"x")])))), "no_skill");
    assert_eq!(code(fx.inspect(&fx.archive("not.zip", b"plain text, no zip at all"))), "not_a_zip");
}

#[test]
fn skills_that_omp_would_not_load_say_why_and_are_not_installed() {
    let fx = fixture();
    let bytes = zip_of(&[
        E::File("good/SKILL.md", md("good", "Works").as_bytes()),
        E::File("nodesc/SKILL.md", b"---\nname: nodesc\n---\nbody"),
        E::File("plain/SKILL.md", b"# no frontmatter"),
        E::File("spaced/SKILL.md", md("My Skill", "Has a space").as_bytes()),
        E::File("off/SKILL.md", b"---\nname: off\ndescription: Off\nenabled: false\n---\n"),
        E::File("lower/skill.md", md("lower", "Lowercase file").as_bytes()),
        E::File("twin/SKILL.md", md("good", "Same name as good").as_bytes()),
        E::File("unnamed/SKILL.md", b"---\ndescription: The folder names it\n---\n"),
    ]);
    let archive = fx.archive("mixed.zip", &bytes);
    let seen = fx.inspect(&archive).unwrap();
    let problems: Vec<(&str, bool)> = seen.skills.iter().map(|s| (s.name.as_str(), s.problem.is_some())).collect();
    assert_eq!(
        problems,
        [("good", false), ("lower", true), ("nodesc", true), ("off", true), ("plain", true), ("My Skill", true), ("good", true), ("unnamed", false)]
    );
    let problem = |n: usize| seen.skills[n].problem.clone().unwrap();
    assert!(problem(1).contains("named “skill.md”"), "{}", problem(1));
    assert!(problem(2).contains("no description"));
    assert!(problem(5).contains("has spaces"));
    assert!(problem(6).contains("another skill in the archive"));

    // Without names: the installable ones. A named one with a problem is refused with it.
    install_file(&fx.job(&archive)).unwrap();
    assert_eq!(fx.listing(), ["good", "unnamed"]);
    let mut job = fx.job(&archive);
    job.names = Some(vec!["nodesc".into()]);
    let e = install_file(&job).unwrap_err();
    assert_eq!(e.code, "skill_invalid");
    assert!(e.message.contains("no description"), "{}", e.message);
    job.names = Some(vec!["missing".into()]);
    assert_eq!(code(install_file(&job)), "invalid_params");
}

#[test]
fn unsafe_entries_refuse_the_whole_archive() {
    let fx = fixture();
    let skill = md("pdf", "PDFs");
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("slip", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf/../../evil.sh", b"x")])),
        ("backslash slip", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf\\..\\..\\evil.sh", b"x")])),
        ("absolute", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("/etc/evil", b"x")])),
        ("drive", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("C:/evil", b"x")])),
        ("link", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::Link("pdf/passwd", "/etc/passwd")])),
        ("device", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::Attrs("pdf/tty", 0o020_644 << 16)])),
        ("fifo", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::Attrs("pdf/pipe", 0o010_644 << 16)])),
        ("case", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf/Ref.md", b"a"), E::File("pdf/ref.md", b"b")])),
        ("unicode", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf/caf\u{e9}.md", b"a"), E::File("pdf/cafe\u{301}.md", b"b")])),
        ("file and folder", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf/ref", b"a"), E::File("pdf/ref/b.md", b"b")])),
        ("control", zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf/a\u{7}.md", b"a")])),
    ];
    for (what, bytes) in cases {
        let archive = fx.archive(&format!("{}.zip", what.replace(' ', "-")), &bytes);
        let e = fx.inspect(&archive).expect_err(what);
        assert_eq!(e.code, "archive_unsafe", "{what}: {}", e.message);
        assert_eq!(install_file(&fx.job(&archive)).unwrap_err().code, "archive_unsafe", "{what}");
    }
    assert!(fx.listing().is_empty(), "nothing was written");
    assert!(!fx.root.parent().unwrap().join("evil.sh").exists());

    // The same path listed twice (only its central directory entry renamed: zip writers refuse it).
    let mut twice = zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf/a.md", b"a"), E::File("pdf/b.md", b"b")]);
    let at = cd_header(&twice, "pdf/b.md");
    twice[at + 46..at + 46 + 8].copy_from_slice(b"pdf/a.md");
    assert_eq!(code(fx.inspect(&fx.archive("twice.zip", &twice))), "archive_unsafe");

    // An encrypted entry.
    let mut locked = zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf/a.md", b"a")]);
    let at = cd_header(&locked, "pdf/a.md");
    locked[at + 8] |= 1;
    assert_eq!(code(fx.inspect(&fx.archive("locked.zip", &locked))), "archive_unsupported");
}

#[test]
fn bombs_and_oversized_archives_are_refused_before_unpacking() {
    let fx = fixture();
    let skill = md("pdf", "PDFs");
    // 4 MiB of zeros deflate to a few KiB: far past the ratio.
    let zeros = vec![0u8; 4 << 20];
    let bomb = fx.archive("bomb.zip", &zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::File("pdf/zeros.bin", &zeros)]));
    let e = fx.inspect(&bomb).unwrap_err();
    assert_eq!(e.code, "archive_too_big");
    assert!(e.message.contains("zip bomb"), "{}", e.message);

    // The same data stored uncompressed is fine (ratio 1), until the caps say otherwise.
    let plain = fx.archive("plain.zip", &zip_of(&[E::File("pdf/SKILL.md", skill.as_bytes()), E::Stored("pdf/zeros.bin", &zeros[..2 << 20])]));
    assert!(fx.inspect(&plain).is_ok());
    let open = |limits: Limits| Archive::open(&plain, "plain.zip", &limits).map(|_| ());
    assert_eq!(code(open(Limits { unpacked: 1 << 20, ..LIMITS })), "archive_too_big");
    assert_eq!(code(open(Limits { entries: 1, ..LIMITS })), "archive_too_big");
    assert_eq!(code(open(Limits { archive: 1 << 10, ..LIMITS })), "archive_too_big");
    let mut f = File::open(&plain).unwrap();
    assert_eq!(declared_entries(&mut f).unwrap(), Some(2));
}

#[test]
fn declared_sizes_are_not_trusted() {
    let fx = fixture();
    let mut bytes = zip_of(&[E::File("pdf/SKILL.md", md("pdf", "PDFs").as_bytes()), E::Stored("pdf/data.txt", &[b'a'; 100])]);
    // The directory claims 40 bytes: reading stops there and the CRC no longer matches.
    let at = cd_header(&bytes, "pdf/data.txt");
    bytes[at + 24..at + 28].copy_from_slice(&40u32.to_le_bytes());
    let archive = fx.archive("liar.zip", &bytes);
    assert_eq!(fx.inspect(&archive).unwrap().skills[0].bytes, u64::try_from(md("pdf", "PDFs").len()).unwrap() + 40);
    let e = install_file(&fx.job(&archive)).unwrap_err();
    assert_eq!(e.code, "archive_damaged", "{}", e.message);
    assert!(fx.listing().is_empty(), "no folder, no staging left");
}

#[test]
fn replacing_happens_in_one_step_and_only_when_asked() {
    let fx = fixture();
    // A hand-made skill of that name, and another folder whose SKILL.md claims the name.
    let old = fx.user.join("pdf");
    std::fs::create_dir_all(old.join("references")).unwrap();
    std::fs::write(old.join("SKILL.md"), md("pdf", "Old")).unwrap();
    std::fs::write(old.join("references/old.md"), "old").unwrap();
    std::fs::create_dir_all(fx.user.join("pdf-copy")).unwrap();
    std::fs::write(fx.user.join("pdf-copy/SKILL.md"), md("PDF", "A copy, upper case")).unwrap();

    let good = fx.archive("pdf.zip", &zip_of(&[E::File("pdf/SKILL.md", md("pdf", "New").as_bytes()), E::File("pdf/references/new.md", b"new")]));
    let seen = fx.inspect(&good).unwrap();
    let conflicts: Vec<(&str, Option<&str>, bool)> = seen.skills[0].conflicts.iter().map(|c| (c.path.rsplit('/').next().unwrap(), c.name.as_deref(), c.uploaded)).collect();
    assert_eq!(conflicts, [("pdf", Some("pdf"), false), ("pdf-copy", Some("PDF"), false)]);
    let e = install_file(&fx.job(&good)).unwrap_err();
    assert_eq!(e.code, "skill_exists");
    assert_eq!(std::fs::read_to_string(old.join("SKILL.md")).unwrap(), md("pdf", "Old"));

    // A replace whose unpacking fails leaves the old folder exactly as it was.
    let mut broken = zip_of(&[E::File("pdf/SKILL.md", md("pdf", "Broken").as_bytes()), E::Stored("pdf/data.txt", b"0123456789abcdef")]);
    let data = broken.windows(16).position(|w| w == b"0123456789abcdef").unwrap();
    broken[data] = b'X';
    let broken = fx.archive("broken.zip", &broken);
    let job = fx.replacing(&broken);
    assert_eq!(code(install_file(&job)), "archive_damaged");
    assert_eq!(std::fs::read_to_string(old.join("SKILL.md")).unwrap(), md("pdf", "Old"));
    assert!(old.join("references/old.md").is_file());
    assert_eq!(fx.listing(), ["pdf", "pdf-copy"], "no staging left");

    // Asked to: the new folder takes the name, the old ones are gone.
    let job = fx.replacing(&good);
    let placed = install_file(&job).unwrap();
    assert!(placed[0].replaced);
    assert_eq!(std::fs::read_to_string(old.join("SKILL.md")).unwrap(), md("pdf", "New"));
    assert!(old.join("references/new.md").is_file() && !old.join("references/old.md").exists());
    assert_eq!(fx.listing(), ["pdf"]);
    assert!(fx.inspect(&good).unwrap().skills[0].conflicts[0].uploaded);

    // Something that isn't a skill folder in the way is never replaced.
    std::fs::remove_dir_all(&old).unwrap();
    std::fs::write(&old, "a file").unwrap();
    assert_eq!(code(install_file(&fx.replacing(&good))), "skill_exists");
    assert_eq!(std::fs::read_to_string(&old).unwrap(), "a file");
}

#[test]
fn a_replace_only_replaces_the_folders_the_review_showed() {
    let fx = fixture();
    std::fs::create_dir_all(fx.user.join("pdf")).unwrap();
    std::fs::write(fx.user.join("pdf/SKILL.md"), md("pdf", "Old")).unwrap();
    let archive = fx.archive("two.zip", &zip_of(&[E::File("pdf/SKILL.md", md("pdf", "New").as_bytes()), E::File("notes/SKILL.md", md("notes", "Notes").as_bytes())]));
    // The review: pdf replaces its folder, notes replaces nothing.
    let job = fx.replacing(&archive);
    assert_eq!(job.replacing["pdf"], [fx.user.join("pdf").to_string_lossy().into_owned()]);
    assert!(job.replacing["notes"].is_empty());

    // Since then: a folder claiming pdf's name, and one named like notes (another picked skill).
    std::fs::create_dir_all(fx.user.join("pdf-mine")).unwrap();
    std::fs::write(fx.user.join("pdf-mine/SKILL.md"), md("pdf", "Mine")).unwrap();
    let e = install_file(&job).unwrap_err();
    assert_eq!(e.code, "skill_exists");
    assert!(e.message.contains("pdf-mine holds a skill of that name, and the review didn't show it"), "{}", e.message);
    std::fs::remove_dir_all(fx.user.join("pdf-mine")).unwrap();
    std::fs::create_dir_all(fx.user.join("Notes")).unwrap();
    std::fs::write(fx.user.join("Notes/SKILL.md"), md("notes", "Hand-made")).unwrap();
    assert_eq!(code(install_file(&job)), "skill_exists");
    // Nothing was touched: the old pdf, the new Notes, no staging.
    assert_eq!(std::fs::read_to_string(fx.user.join("pdf/SKILL.md")).unwrap(), md("pdf", "Old"));
    assert_eq!(std::fs::read_to_string(fx.user.join("Notes/SKILL.md")).unwrap(), md("notes", "Hand-made"));
    assert_eq!(fx.listing(), ["Notes", "pdf"]);

    // A shown folder that went away is a change too.
    std::fs::remove_dir_all(fx.user.join("Notes")).unwrap();
    std::fs::remove_dir_all(fx.user.join("pdf")).unwrap();
    let e = install_file(&job).unwrap_err();
    assert!(e.code == "skill_exists" && e.message.contains("is no longer there"), "{}", e.message);
    assert!(fx.listing().is_empty());

    // Reviewed again: installs.
    let placed = install_file(&fx.replacing(&archive)).unwrap();
    assert_eq!(placed.iter().map(|p| (p.name.as_str(), p.replaced)).collect::<Vec<_>>(), [("notes", false), ("pdf", false)]);
}

#[test]
fn place_swaps_without_a_moment_where_the_folder_is_missing() {
    let fx = fixture();
    std::fs::create_dir_all(fx.user.join("pdf")).unwrap();
    std::fs::write(fx.user.join("pdf/v"), "1").unwrap();
    let staging = make_staging(&fx.user).unwrap();
    std::fs::write(staging.join("v"), "2").unwrap();
    assert!(place(&staging, &fx.user.join("pdf"), &[fx.user.join("pdf")]).unwrap());
    assert_eq!(std::fs::read_to_string(fx.user.join("pdf/v")).unwrap(), "2");
    assert_eq!(fx.listing(), ["pdf"]);
    // Placing where nothing is: a plain rename that never overwrites.
    let staging = make_staging(&fx.user).unwrap();
    assert!(!place(&staging, &fx.user.join("new"), &[]).unwrap());
    let staging = make_staging(&fx.user).unwrap();
    std::fs::write(staging.join("x"), "x").unwrap();
    assert!(rename_new(&staging, &fx.user.join("pdf")).is_err(), "an existing folder is not overwritten");
    assert_eq!(std::fs::read_to_string(fx.user.join("pdf/v")).unwrap(), "2");
}

#[test]
fn project_conflicts_are_checked_too() {
    let fx = fixture();
    let project = fx.root.join("proj");
    std::fs::create_dir_all(project_dir(&project).join("review")).unwrap();
    let archive = fx.archive("review.zip", &zip_of(&[E::File("review/SKILL.md", md("review", "Reviews").as_bytes())]));
    let scopes = [(InstallScope::User, fx.user.clone()), (InstallScope::Project, project_dir(&project))];
    let seen = inspect_file(&archive, "review.zip", &scopes, &LIMITS).unwrap();
    assert_eq!(seen.skills[0].conflicts.iter().map(|c| c.scope).collect::<Vec<_>>(), [InstallScope::Project]);
    // The user scope is free.
    install_file(&fx.job(&archive)).unwrap();
    assert!(fx.user.join("review/SKILL.md").is_file());
}

#[test]
fn removal_deletes_only_folders_unpacked_from_an_archive() {
    let fx = fixture();
    let archive = fx.archive("pdf.zip", &zip_of(&[E::File("pdf/SKILL.md", md("pdf", "PDFs").as_bytes())]));
    install_file(&fx.job(&archive)).unwrap();
    let project = fx.root.join("proj");
    let pdir = project_dir(&project);
    std::fs::create_dir_all(pdir.join("hand")).unwrap();
    std::fs::write(pdir.join("hand/SKILL.md"), md("hand", "Hand-made")).unwrap();
    let projects = [(pdir.clone(), project.clone())];

    let e = remove_folder(&pdir.join("hand/SKILL.md"), &fx.user, &projects).unwrap_err();
    assert!(e.message.contains("wasn't installed from an archive"), "{}", e.message);
    assert!(pdir.join("hand/SKILL.md").is_file());
    // A marker alone doesn't make any folder removable: it must be in a skills folder.
    let elsewhere = fx.root.join("elsewhere/pdf");
    std::fs::create_dir_all(&elsewhere).unwrap();
    std::fs::write(elsewhere.join(MARKER), "{}").unwrap();
    assert_eq!(code(remove_folder(&elsewhere, &fx.user, &projects)), "invalid_params");
    assert!(elsewhere.is_dir());

    let removed = remove_folder(&fx.user.join("pdf/SKILL.md"), &fx.user, &projects).unwrap();
    assert_eq!((removed.name.as_str(), removed.reach.as_deref()), ("pdf", None));
    assert!(fx.listing().is_empty(), "folder and staging gone");

    // A project skill reaches that project's sessions.
    let mut job = fx.job(&archive);
    job.scope = InstallScope::Project;
    job.dir = pdir.clone();
    install_file(&job).unwrap();
    let removed = remove_folder(&pdir.join("pdf"), &fx.user, &projects).unwrap();
    assert_eq!(removed.reach.as_deref(), Some(project.as_path()));
    assert!(!pdir.join("pdf").exists() && pdir.join("hand").is_dir());
}

#[test]
fn names_must_make_a_loadable_folder() {
    assert!(check_name("pdf-forms").is_ok());
    assert!(check_name("Résumé").is_ok(), "omp loads any name without a slash");
    let long = "x".repeat(65);
    for bad in ["", "a/b", "a\\b", "my skill", ".hidden", "con", "a:b", "x.", long.as_str()] {
        assert!(check_name(bad).is_err(), "{bad:?}");
    }
    assert_eq!(fold("PDF"), fold("pdf"));
    assert_eq!(fold("caf\u{e9}"), fold("cafe\u{301}"));
}
