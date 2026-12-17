use super::*;

// `glab auth status` of the same four hosts by real glab releases (in a lab, against a mock
// GitLab): gitlab.com with a revoked token, gitlab.lab.test signed in, code.lab.test unreachable,
// empty.lab.test without a token.
const STATUS_1_36: &str = include_str!("../testdata/glab-auth-status-1.36.0.txt");
const STATUS_1_46: &str = include_str!("../testdata/glab-auth-status-1.46.0.txt");
const STATUS_1_90: &str = include_str!("../testdata/glab-auth-status-1.90.0.txt");
const STATUS_1_140: &str = include_str!("../testdata/glab-auth-status-1.140.0.txt");
const STATUS_JSON: &str = include_str!("../testdata/glab-auth-status-1.140.0.json");
// `glab auth login --web` (stderr) of real glab releases: signed in (1.140.0 with
// `--insecure-storage --setup-git-credential-helper`; 1.90.0 with a configured client_id), a
// self-managed host without glab's OAuth application (1.140.0; 1.90.0 without client_id), access
// denied in the browser, port 7171 taken, a bad GITLAB_TOKEN in glab's environment.
const LOGIN_OK: &str = include_str!("../testdata/glab-auth-login-ok-1.140.txt");
const LOGIN_OK_1_90: &str = include_str!("../testdata/glab-auth-login-ok-1.90.txt");
const LOGIN_NO_APP: &str = include_str!("../testdata/glab-auth-login-noapp-1.140.txt");
const LOGIN_NO_CLIENT_ID_1_90: &str =
    include_str!("../testdata/glab-auth-login-noclientid-1.90.txt");
const LOGIN_DENIED: &str = include_str!("../testdata/glab-auth-login-denied-1.140.txt");
const LOGIN_PORT_BUSY: &str = include_str!("../testdata/glab-auth-login-busy-1.140.txt");
const LOGIN_ENV_TOKEN: &str = include_str!("../testdata/glab-auth-login-envtoken-1.140.txt");

fn lines(text: &str) -> Vec<String> {
    text.lines().map(str::to_string).collect()
}

fn events(text: &str) -> Vec<LoginEvent> {
    text.lines().flat_map(login_line).collect()
}

/// `(host, login, standing, error)` of each entry.
fn summary(entries: &[Entry]) -> Vec<(String, String, Standing, Option<String>)> {
    entries
        .iter()
        .map(|e| {
            (
                e.account.host.clone(),
                e.account.login.clone(),
                e.standing,
                e.account.error.clone(),
            )
        })
        .collect()
}

#[test]
fn reads_glab_versions() {
    assert_eq!(
        parse_version("glab 1.140.0 (4f7fcdcd0)").as_deref(),
        Some("1.140.0")
    );
    assert_eq!(
        parse_version("glab version 1.36.0").as_deref(),
        Some("1.36.0")
    );
    assert_eq!(
        parse_version("glab version 1.22.0 (2022-03-22)").as_deref(),
        Some("1.22.0")
    );
    assert_eq!(
        parse_version("Current glab version: 1.46.0").as_deref(),
        Some("1.46.0")
    );
    assert_eq!(parse_version("glab DEV (none)"), None);
    assert!(since(Some("1.90.0"), WEB_SINCE) && !since(Some("1.89.0"), WEB_SINCE));
    assert!(
        since(None, WEB_SINCE) && since(Some("dev"), WEB_SINCE),
        "an unknown version is taken as the newest"
    );
    assert!(!since(Some("1.78.0"), ALL_SINCE) && since(Some("1.79.0"), ALL_SINCE));
    assert!(!since(Some("1.121.0"), JSON_SINCE) && since(Some("1.122.0"), JSON_SINCE));
    assert!(
        !since(Some("1.110.0"), FILE_STORAGE_SINCE) && since(Some("1.111.0"), FILE_STORAGE_SINCE)
    );
    assert!(!since(Some("1.123.0"), GIT_HELPER_SINCE) && since(Some("1.124.0"), GIT_HELPER_SINCE));
    let old = too_old("1.36.0");
    assert_eq!(old.code, "glab_error");
    assert!(
        old.message
            .starts_with("glab 1.36.0 can't sign in from the app")
            && old.hint.unwrap().contains("glab auth login")
    );
}

#[test]
fn parses_glab_auth_status_json() {
    let entries = parse_status_json(STATUS_JSON).unwrap();
    assert_eq!(
        summary(&entries),
        [
            ("gitlab.lab.test".into(), "lab-user".into(), Standing::Ok, None),
            (
                "code.lab.test".into(),
                String::new(),
                Standing::Unchecked,
                Some("GitLab didn't answer: Get \"https://127.0.0.1:9/api/v4/user\": dial tcp 127.0.0.1:9: connect: connection refused".into())
            ),
            ("gitlab.com".into(), String::new(), Standing::Failed, Some("GitLab no longer accepts its token".into())),
            ("empty.lab.test".into(), String::new(), Standing::Failed, Some(NOT_SIGNED_IN.into())),
        ],
        "working first, then unchecked; gitlab.com first among the failed"
    );
    let signed = &entries[0].account;
    assert_eq!(
        (
            signed.ok,
            signed.active,
            signed.token_source.as_deref(),
            signed.git_protocol.as_deref()
        ),
        (true, true, Some("config file"), Some("https"))
    );
    assert_eq!(entries[3].account.token_source, None, "no token");
    // `glab auth status` with no host configured answers an error object, not hosts.
    assert_eq!(
        parse_status_json(
            r#"{"error":{"message":"no GitLab instances have been authenticated with glab; run `glab auth login` to authenticate"}}"#
        ),
        None
    );
    assert_eq!(parse_status_json("not json"), None);
}

#[test]
fn parses_glab_auth_status_text_of_every_version() {
    let json = summary(&parse_status_json(STATUS_JSON).unwrap());
    for (version, text) in [
        ("1.36.0", STATUS_1_36),
        ("1.46.0", STATUS_1_46),
        ("1.90.0", STATUS_1_90),
        ("1.140.0", STATUS_1_140),
    ] {
        let entries = parse_status_text(text);
        assert_eq!(summary(&entries), json, "glab {version}");
        let signed = &entries[0].account;
        assert_eq!(
            (
                signed.token_source.as_deref(),
                signed.git_protocol.as_deref()
            ),
            (Some("/home/u/.config/glab-cli/config.yml"), Some("https")),
            "glab {version}"
        );
        assert_eq!(entries[2].account.git_protocol.as_deref(), Some("ssh"));
    }
    // glab 1.120+ says where a token lives also when it fails.
    assert_eq!(
        parse_status_text(STATUS_1_140)[2]
            .account
            .token_source
            .as_deref(),
        Some("configuration file (plaintext)")
    );
    // A token from tf-hostd's environment, and one the keyring can't give (glab 1.120+).
    let env = "gitlab.com\n  ✓ Logged in to gitlab.com as env-user (GITLAB_TOKEN)\n  ✓ Token found in environment variable GITLAB_TOKEN: **************************\n\n! Token is from environment variable GITLAB_TOKEN. This takes precedence over tokens stored in config or keyring.\n  Run type glab to find the source.\n";
    let e = &parse_status_text(env)[0];
    assert_eq!(
        (
            e.account.login.as_str(),
            e.standing,
            e.account.token_source.as_deref()
        ),
        ("env-user", Standing::Ok, Some("GITLAB_TOKEN"))
    );
    let locked = "gitlab.com\n  x gitlab.com: could not read the token: failed to read \"token\" from the operating system keyring for host \"gitlab.com\": prompt dismissed\n";
    let e = &parse_status_text(locked)[0];
    assert_eq!(
        (e.standing, e.account.error.as_deref()),
        (
            Standing::Failed,
            Some("glab can't read its token from the system keyring")
        )
    );
    // No host at all, in each version's words; and anything else.
    for none in [
        "No GitLab instance has been authenticated with glab. Run `glab auth login` to authenticate.\n",
        "\nNo GitLab instances have been authenticated with glab. Run `glab auth login` to authenticate.\n\n",
        "          \n   ERROR  \n          \n  no GitLab instances have been authenticated with glab; run `glab auth login` to authenticate.   \n",
    ] {
        assert!(
            parse_status_text(none).is_empty() && no_hosts(none),
            "{none:?}"
        );
    }
    assert!(
        parse_status_text("unknown flag: --all\n\nUsage:  glab auth status [flags]\n").is_empty()
    );
}

#[test]
fn reads_the_api_errors() {
    assert_eq!(
        judge("GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}").0,
        Standing::Failed
    );
    assert_eq!(judge("token refresh: oauth2: \"invalid_grant\" \"The provided authorization grant is invalid\"").0, Standing::Failed);
    assert_eq!(judge("Get \"https://gitlab.example.com/api/v4/user\": dial tcp: lookup gitlab.example.com: no such host").0, Standing::Unchecked);
    assert_eq!(
        judge("Get \"https://gitlab.example.com/api/v4/user\": context deadline exceeded").0,
        Standing::Unchecked
    );
    assert_eq!(judge("Get \"https://gitlab.example.com/api/v4/user\": tls: failed to verify certificate: x509: certificate signed by unknown authority").0, Standing::Unchecked);
    assert_eq!(
        judge(""),
        (Standing::Failed, "its token doesn't work".into())
    );
    assert_eq!(
        judge("GET https://gitlab.com/api/v4/user: 500 {message: 500 Internal Server Error}").0,
        Standing::Failed
    );
}

#[test]
fn parses_glab_auth_login_output() {
    let ok = events(LOGIN_OK);
    let Some(LoginEvent::Url(url)) = ok.first() else {
        panic!("{ok:?}")
    };
    assert!(
        url.starts_with("https://localhost:8443/oauth/authorize?client_id="),
        "{url}"
    );
    let redirect = authflow::loopback_redirect(url).expect("a loopback redirect");
    assert_eq!(
        (redirect.port, redirect.path.as_str(), redirect.uri.as_str()),
        (
            7171,
            "/auth/redirect",
            "http://localhost:7171/auth/redirect"
        )
    );
    assert!(redirect.state.is_some());
    assert_eq!(
        ok[1..],
        [
            LoginEvent::AppHint(
                "http://localhost:7171/auth/redirect".into(),
                "openid profile read_user write_repository api".into()
            ),
            LoginEvent::GitConfigured,
            LoginEvent::LoggedIn("lab-user".into()),
            LoginEvent::Stored(false),
            LoginEvent::Saved("/home/u/.config/glab-cli/config.yml".into()),
        ]
    );
    let old = events(LOGIN_OK_1_90);
    assert!(
        matches!(&old[0], LoginEvent::Url(u) if u.contains("client_id=0123456789abcdef")),
        "{old:?}"
    );
    assert_eq!(
        old[1..],
        [
            LoginEvent::LoggedIn("lab-user".into()),
            LoginEvent::Saved("/home/u/.config/glab-cli/config.yml".into())
        ]
    );
    assert!(events(LOGIN_ENV_TOKEN).contains(&LoginEvent::EnvToken("GITLAB_TOKEN".into())));
    // Older glab's wording for a token in its environment, and a host without a keyring.
    assert_eq!(
        login_line(
            "WARNING: One of GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN environment variables is set. If you don't want to use it for glab, unset it."
        ),
        [LoginEvent::EnvToken(
            "GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN".into()
        )]
    );
    assert_eq!(
        login_line(
            "WARNING: The operating system keyring is unavailable. Storing credentials as plaintext in the configuration file."
        ),
        [LoginEvent::Stored(false)]
    );
    assert_eq!(
        login_line("✓ Stored your credentials in the operating system keyring."),
        [LoginEvent::Stored(true)]
    );
    // Failures say nothing but their error block.
    for failed in [LOGIN_NO_APP, LOGIN_NO_CLIENT_ID_1_90, LOGIN_PORT_BUSY] {
        assert_eq!(events(failed), [], "{failed}");
    }
    // Output split anywhere reads the same.
    let mut p = LoginParser::new();
    let mut got: Vec<String> = LOGIN_OK
        .as_bytes()
        .chunks(7)
        .flat_map(|c| p.feed(c))
        .collect();
    got.extend(p.finish());
    assert_eq!(got, lines(LOGIN_OK));
}

#[test]
fn explains_failures() {
    let reason =
        |text: &str, env: Option<&str>| failure_reason(&lines(text), "gitlab.example.com", env);
    for no_app in [LOGIN_NO_APP, LOGIN_NO_CLIENT_ID_1_90] {
        let r = reason(no_app, None);
        assert!(
            r.starts_with("gitlab.example.com has no OAuth application glab can sign in with"),
            "{r}"
        );
        assert!(
            r.contains("`glab auth login --hostname gitlab.example.com --stdin`")
                && r.contains("scopes api and write_repository"),
            "{r}"
        );
    }
    assert!(reason(LOGIN_PORT_BUSY, None).starts_with("Port 7171 on this host is taken"));
    assert_eq!(
        reason(LOGIN_DENIED, None),
        "authorization error: access_denied."
    );
    assert_eq!(
        reason(LOGIN_ENV_TOKEN, Some("GITLAB_TOKEN")),
        "GITLAB_TOKEN in tf-hostd's environment comes before glab's own sign-in, and GitLab doesn't accept it. Remove it from tf-hostd's environment to store a sign-in."
    );
    assert_eq!(
        reason(LOGIN_ENV_TOKEN, None),
        "error using API: GET https://localhost:8443/api/v4/user: 401 {message: 401 Unauthorized}."
    );
    assert!(
        reason(
            "unknown flag: --web\n\nUsage:  glab auth login [flags]\n",
            None
        )
        .contains("needs glab 1.90 or later")
    );
    assert_eq!(
        reason("DEPRECATION WARNING: x\nsomething broke\n", None),
        "something broke"
    );
    assert_eq!(reason("", None), "glab stopped without saying why");
}

#[test]
fn checks_host_names() {
    assert_eq!(check_host("GitLab.com").unwrap(), "gitlab.com");
    assert_eq!(
        check_host("gitlab.example.com:8443").unwrap(),
        "gitlab.example.com:8443"
    );
    for bad in [
        "",
        "-x.com",
        "a..b",
        "a b",
        "x.com:0",
        "https://gitlab.com",
        "a/b",
    ] {
        let e = check_host(bad).unwrap_err();
        assert!(
            e.code == "invalid_params" && e.message.ends_with("is not a GitLab host name"),
            "{bad}: {e:?}"
        );
    }
}

#[test]
fn says_how_the_sign_in_went() {
    let mut s = SignIn::new("gitlab.com");
    s.login = Some("lab-user".into());
    s.keyring = Some(false);
    s.config_file = Some("/home/u/.config/glab-cli/config.yml".into());
    assert_eq!(
        done_message("gitlab.com", &s, Some(Ok(()))),
        "Signed in to gitlab.com as lab-user. glab keeps the token in its config file (/home/u/.config/glab-cli/config.yml). git uses it for HTTPS to gitlab.com."
    );
    s.keyring = Some(true);
    s.env_token = Some("GITLAB_TOKEN".into());
    assert_eq!(
        done_message(
            "gitlab.com",
            &s,
            Some(Err(
                "git config --global --add failed: could not lock config file".into()
            ))
        ),
        "Signed in to gitlab.com as lab-user. glab keeps the token in the system keyring. GITLAB_TOKEN in tf-hostd's environment still comes before it where it applies. Couldn't set git up to use it: git config --global --add failed: could not lock config file"
    );
    assert_eq!(
        done_message("gitlab.com", &SignIn::new("gitlab.com"), None),
        "Signed in to gitlab.com. glab keeps the token in its config file."
    );
    assert_eq!(
        helper_value(Path::new("/home/u/.local/bin/glab")),
        "!/home/u/.local/bin/glab auth git-credential"
    );
    assert_eq!(
        helper_value(Path::new("/opt/my tools/glab")),
        "!'/opt/my tools/glab' auth git-credential"
    );
}

fn account(host: &str, login: &str, standing: Standing, error: Option<&str>) -> Entry {
    entry(
        host.into(),
        Some(login.into()),
        standing,
        error.map(str::to_string),
        None,
        None,
    )
}

#[test]
fn setup_items() {
    let ids = |p: &SetupPart| p.issue.as_ref().map(|i| i.id.clone());
    // A fresh glab knows gitlab.com without a token.
    let fresh = [account(
        "gitlab.com",
        "",
        Standing::Failed,
        Some(NOT_SIGNED_IN),
    )];
    let out = setup_from(Ok(&fresh), Some("1.140.0"), false, true);
    assert_eq!(
        (ids(&out), out.glab_signed_in),
        (Some(ISSUE_SIGN_IN.into()), Some(false))
    );
    let issue = out.issue.unwrap();
    assert_eq!(
        (
            issue.severity,
            issue.fixable,
            issue.recommended,
            issue.title.as_str()
        ),
        (Severity::Info, false, true, "Sign in to GitLab")
    );
    assert!(
        issue.detail.contains("It is not signed in on this host.")
            && issue.detail.contains("`glab auth login`"),
        "{}",
        issue.detail
    );
    // No repository on GitLab: still offered, not recommended.
    assert!(
        !setup_from(Ok(&fresh), None, false, false)
            .issue
            .unwrap()
            .recommended
    );
    // A token that stopped working is named.
    let revoked = [
        account(
            "gitlab.example.com",
            "me",
            Standing::Failed,
            Some("GitLab no longer accepts its token"),
        ),
        fresh[0].clone(),
    ];
    let detail = setup_from(Ok(&revoked), None, false, true)
        .issue
        .unwrap()
        .detail;
    assert!(detail.contains("Its sign-in as me on gitlab.example.com no longer works (GitLab no longer accepts its token)."), "{detail}");
    // glab too old to sign in from the app says so.
    let detail = setup_from(Ok(&fresh), Some("1.36.0"), false, true)
        .issue
        .unwrap()
        .detail;
    assert!(
        detail.contains("This glab (1.36.0) is too old to sign in from the app"),
        "{detail}"
    );
    // GITLAB_TOKEN in the daemon's environment: signing in can't help.
    assert_eq!(ids(&setup_from(Ok(&fresh), None, true, true)), None);
    // A sign-in glab couldn't check (GitLab unreachable) counts.
    let offline = [
        account(
            "code.lab.test",
            "",
            Standing::Unchecked,
            Some("GitLab didn't answer: …"),
        ),
        fresh[0].clone(),
    ];
    let out = setup_from(Ok(&offline), None, false, true);
    assert_eq!((ids(&out), out.glab_signed_in), (None, Some(true)));
    // glab couldn't tell: no verdict, no issue.
    let out = setup_from(Err(()), None, false, true);
    assert_eq!((ids(&out), out.glab_signed_in), (None, None));
}

// ── against a scripted glab (a shell script: unix only) ──

/// Tests that use the status cache or sign in (which resets it) run one at a time.
#[cfg(unix)]
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A stand-in `glab`. `--version` prints `version`; `auth status` prints `status.json` for
/// `--output json` (`status-signed.json` once signed in; refused like glab before 1.122 when
/// `status.nojson` exists), else `status.txt` (`--all` refused like glab before 1.79 when
/// `status.noall` exists), sleeping `status.sleep` seconds first and recording its arguments in
/// `status.runs`. `auth login` records its arguments, environment and whether stdin was closed,
/// then runs `login.sh`.
#[cfg(unix)]
fn fake_glab(dir: &Path, version: &str, login: &str) -> PathBuf {
    let script = r#"#!/bin/sh
DIR=$(dirname "$0")
if [ "$1" = --version ]; then
  echo "glab @VERSION@ (4f7fcdcd0)"
  exit 0
fi
[ "$1" = auth ] || exit 64
case "$2" in
status)
  echo "$*" >> "$DIR/status.runs"
  [ -f "$DIR/status.sleep" ] && sleep "$(cat "$DIR/status.sleep")"
  case " $* " in
  *" --output "*)
    if [ -f "$DIR/status.nojson" ]; then printf '          \n   ERROR  \n          \n  Unknown flag: --output.     \n\n  Try --help for usage.\n' >&2; exit 1; fi
    if [ -f "$DIR/signed" ]; then cat "$DIR/status-signed.json"; else cat "$DIR/status.json"; fi
    exit 1 ;;
  *" --all "*)
    if [ -f "$DIR/status.noall" ]; then printf 'unknown flag: --all\n\nUsage:  glab auth status [flags]\n' >&2; exit 1; fi ;;
  esac
  cat "$DIR/status.txt" >&2
  exit 1 ;;
login)
  printf '%s\n' "$@" > "$DIR/login.args"
  printf '%s|%s|%s|%s|%s\n' "$NO_COLOR" "$GLAB_NO_PROMPT" "$GLAB_BROWSER" "$BROWSER" "$GLAB_CHECK_UPDATE" > "$DIR/login.env"
  if read -r _; then echo open > "$DIR/login.stdin"; else echo closed > "$DIR/login.stdin"; fi
  . "$DIR/login.sh" ;;
esac
exit 64
"#
    .replace("@VERSION@", version);
    let bin = dir.join("glab");
    crate::test_exe::write_exe(&bin, script);
    std::fs::write(dir.join("login.sh"), login).unwrap();
    bin
}

/// glab's authorization URL (its callback on the port in `$DIR/port`), then waits for the test
/// to `approve` (or `deny`) it.
#[cfg(unix)]
const LOGIN_SCRIPT: &str = r#"echo $$ > "$DIR/login.pid"
HOST=$4
PORT=$(cat "$DIR/port" 2>/dev/null || echo 7171)
printf -- '- Signing into %s\n' "$HOST" >&2
printf 'Failed opening a browser at https://%s/oauth/authorize?client_id=41d4&code_challenge=x&code_challenge_method=S256&redirect_uri=http%%3A%%2F%%2Flocalhost%%3A%s%%2Fauth%%2Fredirect&response_type=code&scope=openid+profile+read_user+write_repository+api&state=st4te\n' "$HOST" "$PORT" >&2
printf 'Encountered error: exec: "%s": executable file not found in $PATH\nTry entering the URL in your browser manually.\n' "$GLAB_BROWSER" >&2
printf 'If the browser shows an error instead of returning here, press Ctrl+C and check that the OAuth application on %s has redirect URI http://localhost:%s/auth/redirect and the scopes openid profile read_user write_repository api.\n' "$HOST" "$PORT" >&2
while [ ! -f "$DIR/approve" ]; do sleep 0.05; done
if [ "$(cat "$DIR/approve")" = deny ]; then
  printf '          \n   ERROR  \n          \n  Could not sign in!          \n  authorization error: access_denied.          \n\n' >&2
  exit 1
fi
case " $* " in *" --setup-git-credential-helper "*) printf '✓ Configured Git to authenticate with glab for %s.\n' "$HOST" >&2 ;; esac
printf '✓ Logged in as lab-user\n' >&2
case " $* " in *" --insecure-storage "*) printf '✓ Stored your credentials in the configuration file.\n' >&2 ;; esac
printf '✓ Configuration saved to %s/config.yml\n  - Host: %s\n' "$DIR" "$HOST" >&2
: > "$DIR/signed"
exit 0
"#;

#[cfg(unix)]
fn run_of(
    bin: &Path,
    host: &str,
    version: &str,
    setup_git: bool,
    env: Vec<(String, String)>,
) -> Run {
    Run {
        bin: bin.to_path_buf(),
        host: host.into(),
        version: Some(version.into()),
        setup_git,
        shim: None,
        env,
        ctx: None,
    }
}

#[cfg(unix)]
async fn until(flow_id: &str, pred: impl Fn(&AuthFlow) -> bool) -> AuthFlow {
    let mut rev = None;
    for _ in 0..100 {
        let f = authflow::wait(flow_id, rev, Some(200)).await.unwrap();
        if pred(&f) {
            return f;
        }
        rev = Some(f.rev);
    }
    panic!(
        "flow never got there: {:?}",
        authflow::wait(flow_id, None, None).await.unwrap()
    );
}

/// The process exists and is not a zombie (a killed child nobody reaped yet is gone too).
#[cfg(unix)]
fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    if unsafe { libc::kill(pid, 0) } != 0 {
        return false;
    }
    std::fs::read_to_string(format!("/proc/{pid}/stat")).map_or(true, |s| {
        s.rsplit(')')
            .next()
            .and_then(|r| r.split_whitespace().next())
            != Some("Z")
    })
}

#[cfg(unix)]
fn pid_in(path: &Path) -> i32 {
    std::fs::read_to_string(path)
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

/// A temporary global git config for the sign-in's git runs.
#[cfg(unix)]
fn git_env(dir: &Path) -> Vec<(String, String)> {
    vec![(
        "GIT_CONFIG_GLOBAL".into(),
        dir.join("gitconfig").to_string_lossy().into_owned(),
    )]
}

#[cfg(unix)]
#[tokio::test]
async fn sign_in_through_the_browser_and_a_pasted_address() {
    use tokio::io::AsyncWriteExt;
    let _serial = SERIAL.lock().await;
    let td = tempfile::tempdir().unwrap();
    let bin = fake_glab(td.path(), "1.140.0", LOGIN_SCRIPT);
    std::fs::write(td.path().join("status.json"), r#"{"hosts":[]}"#).unwrap();
    std::fs::write(
        td.path().join("status-signed.json"),
        STATUS_JSON.replace("gitlab.lab.test", "paste.lab.test"),
    )
    .unwrap();
    // glab's callback server: answers the replayed redirect, then glab finishes.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    std::fs::write(td.path().join("port"), port.to_string()).unwrap();
    let dir = td.path().to_path_buf();
    let callback = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let n = sock.read(&mut buf).await.unwrap();
        sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .await
            .unwrap();
        std::fs::write(dir.join("approve"), "ok").unwrap();
        String::from_utf8_lossy(&buf[..n]).into_owned()
    });

    let flow = start_sign_in(run_of(
        &bin,
        "paste.lab.test",
        "1.140.0",
        true,
        git_env(td.path()),
    ));
    assert_eq!(
        (
            flow.kind.as_str(),
            flow.title.as_str(),
            flow.subject.as_deref()
        ),
        (KIND, "GitLab (paste.lab.test)", Some("paste.lab.test"))
    );
    assert_eq!(flow.message.as_deref(), Some("Starting glab…"));
    let id = flow.flow_id.clone();
    let waiting = until(&id, |f| f.url.is_some() && f.instructions.is_some()).await;
    assert_eq!(waiting.state, AuthFlowState::Waiting);
    assert!(
        waiting
            .url
            .as_deref()
            .unwrap()
            .starts_with("https://paste.lab.test/oauth/authorize?client_id=41d4")
    );
    assert_eq!(
        (waiting.callback_port, waiting.paste),
        (Some(port), AuthPaste::Fallback),
        "the browser comes back to glab's callback server"
    );
    assert_eq!(
        waiting.redirect_uri,
        Some(format!("http://localhost:{port}/auth/redirect"))
    );
    assert!(
        waiting.expires_at.unwrap() <= waiting.started_at + SIGN_IN_TTL.as_millis() as i64,
        "the countdown ends with the sign-in"
    );
    assert_eq!(
        waiting.message.as_deref(),
        Some("Waiting for you to approve it in the browser…")
    );
    assert!(waiting.instructions.as_deref().unwrap().contains(&format!(
        "needs the redirect URI http://localhost:{port}/auth/redirect"
    )));
    // The same host again: the running sign-in, not a second glab.
    assert_eq!(
        start_sign_in(run_of(&bin, "paste.lab.test", "1.140.0", true, Vec::new())).flow_id,
        id
    );
    let args = std::fs::read_to_string(td.path().join("login.args")).unwrap();
    assert_eq!(
        args.lines().collect::<Vec<_>>(),
        [
            "auth",
            "login",
            "--hostname",
            "paste.lab.test",
            "--web",
            "--git-protocol",
            "https",
            "--insecure-storage",
            "--setup-git-credential-helper"
        ]
    );
    let env = std::fs::read_to_string(td.path().join("login.env")).unwrap();
    assert_eq!(env.trim(), format!("1|1|{NO_BROWSER}|{NO_BROWSER}|false"));
    assert_eq!(
        std::fs::read_to_string(td.path().join("login.stdin"))
            .unwrap()
            .trim(),
        "closed"
    );

    // The browser landed on an error page: its address, pasted, reaches glab's callback server.
    let landed = format!("http://localhost:{port}/auth/redirect?code=c0de&state=st4te");
    authflow::submit(&id, &landed).await.unwrap();
    let request = callback.await.unwrap();
    assert!(
        request.starts_with("GET /auth/redirect?code=c0de&state=st4te HTTP/1.1"),
        "{request}"
    );
    let done = until(&id, |f| f.state.is_final()).await;
    assert_eq!(done.state, AuthFlowState::Done, "{done:?}");
    assert_eq!(
        (
            done.account.as_deref(),
            done.url.as_deref(),
            done.callback_port
        ),
        (Some("lab-user"), None, None)
    );
    assert_eq!(
        done.message.as_deref(),
        Some(format!("Signed in to paste.lab.test as lab-user. glab keeps the token in its config file ({}/config.yml). git uses it for HTTPS to paste.lab.test.", td.path().display()).as_str())
    );
    assert!(
        !td.path().join("gitconfig").exists(),
        "glab ≥ 1.124 sets git up itself"
    );
    // `done` comes with the status looked up again.
    let p = probe(&bin, Some(Duration::ZERO), None)
        .await
        .expect("a fresh status is cached");
    assert_eq!(p.signed_in(), Some(true));
    let status = p.status(Vec::new()).unwrap();
    assert_eq!(
        (
            status.installed,
            status.version.as_deref(),
            status.accounts[0].login.as_str()
        ),
        (true, Some("1.140.0"), "lab-user")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn an_older_glab_gets_git_set_up_by_git_config() {
    if resolve_bin("git").is_none() {
        eprintln!("git is not installed; skipped");
        return;
    }
    let _serial = SERIAL.lock().await;
    let td = tempfile::tempdir().unwrap();
    let bin = fake_glab(td.path(), "1.100.0", LOGIN_SCRIPT);
    std::fs::write(td.path().join("status.txt"), STATUS_1_90).unwrap();
    // A helper set by hand before: glab's replaces it for the host.
    std::fs::write(
        td.path().join("gitconfig"),
        "[credential \"https://old.lab.test\"]\n\thelper = store\n",
    )
    .unwrap();
    let flow = start_sign_in(run_of(
        &bin,
        "old.lab.test",
        "1.100.0",
        true,
        git_env(td.path()),
    ));
    until(&flow.flow_id, |f| f.url.is_some()).await;
    let args = std::fs::read_to_string(td.path().join("login.args")).unwrap();
    assert_eq!(
        args.lines().collect::<Vec<_>>(),
        [
            "auth",
            "login",
            "--hostname",
            "old.lab.test",
            "--web",
            "--git-protocol",
            "https"
        ],
        "glab 1.100 knows neither flag"
    );
    std::fs::write(td.path().join("approve"), "ok").unwrap();
    let done = until(&flow.flow_id, |f| f.state.is_final()).await;
    assert_eq!(done.state, AuthFlowState::Done, "{done:?}");
    assert!(
        done.message
            .as_deref()
            .unwrap()
            .ends_with(" git uses it for HTTPS to old.lab.test."),
        "{done:?}"
    );
    let git = resolve_bin("git").unwrap();
    let cfg = td.path().join("gitconfig").to_string_lossy().into_owned();
    let out = run_cmd(
        &git,
        &[
            "config",
            "--global",
            "--get-all",
            "credential.https://old.lab.test.helper",
        ],
        None,
        &[("GIT_CONFIG_GLOBAL", cfg.as_str())],
        None,
        LOCAL_TIMEOUT,
    )
    .await
    .unwrap();
    assert_eq!(
        out.stdout_str(),
        format!("\n!{} auth git-credential\n", bin.display()),
        "an empty helper first, as glab writes it"
    );
    // glab's helper counts for glab, never for gh.
    let env = [("GIT_CONFIG_GLOBAL", cfg.as_str())];
    assert!(credential_helper(&env).await);
    // Set up already: left alone.
    let run = run_of(&bin, "old.lab.test", "1.100.0", true, git_env(td.path()));
    let before = std::fs::read_to_string(td.path().join("gitconfig")).unwrap();
    setup_git(&run).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(td.path().join("gitconfig")).unwrap(),
        before
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_failed_sign_in_says_why() {
    let _serial = SERIAL.lock().await;
    let td = tempfile::tempdir().unwrap();
    let bin = fake_glab(td.path(), "1.140.0", LOGIN_SCRIPT);
    let flow = start_sign_in(run_of(
        &bin,
        "deny.lab.test",
        "1.140.0",
        true,
        git_env(td.path()),
    ));
    until(&flow.flow_id, |f| f.url.is_some()).await;
    std::fs::write(td.path().join("approve"), "deny").unwrap();
    let failed = until(&flow.flow_id, |f| f.state.is_final()).await;
    assert_eq!(failed.state, AuthFlowState::Failed);
    assert_eq!(
        failed.message.as_deref(),
        Some("authorization error: access_denied.")
    );
    assert!(!td.path().join("gitconfig").exists(), "git is left alone");
    // A self-managed host without an OAuth application for glab says what to run instead.
    let no_app = tempfile::tempdir().unwrap();
    let login = format!(
        "printf '%s' '{}' >&2\nexit 1\n",
        LOGIN_NO_APP.replace('\'', "'\\''")
    );
    let bin = fake_glab(no_app.path(), "1.140.0", &login);
    let flow = start_sign_in(run_of(&bin, "noapp.lab.test", "1.140.0", true, Vec::new()));
    let failed = until(&flow.flow_id, |f| f.state.is_final()).await;
    assert_eq!(failed.state, AuthFlowState::Failed);
    assert!(
        failed
            .message
            .as_deref()
            .unwrap()
            .contains("`glab auth login --hostname noapp.lab.test --stdin`"),
        "{failed:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn cancelling_kills_glab_and_what_it_started() {
    let _serial = SERIAL.lock().await;
    let td = tempfile::tempdir().unwrap();
    let login = format!("sleep 30 &\necho $! > \"$DIR/child.pid\"\n{LOGIN_SCRIPT}");
    let bin = fake_glab(td.path(), "1.140.0", &login);
    let flow = start_sign_in(run_of(
        &bin,
        "cancel.lab.test",
        "1.140.0",
        true,
        git_env(td.path()),
    ));
    until(&flow.flow_id, |f| f.url.is_some()).await;
    let (glab, child) = (
        pid_in(&td.path().join("login.pid")),
        pid_in(&td.path().join("child.pid")),
    );
    assert!(alive(glab) && alive(child));
    authflow::cancel(&flow.flow_id).unwrap();
    let mut gone = false;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if !alive(glab) && !alive(child) {
            gone = true;
            break;
        }
    }
    assert!(gone, "glab and its background child were killed");
    assert_eq!(
        authflow::wait(&flow.flow_id, None, None)
            .await
            .unwrap()
            .state,
        AuthFlowState::Cancelled
    );
    assert!(
        !td.path().join("signed").exists() && !td.path().join("gitconfig").exists(),
        "nothing else ran"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn status_from_json_text_and_older_glab() {
    let _serial = SERIAL.lock().await;
    let runs = |dir: &Path| {
        std::fs::read_to_string(dir.join("status.runs"))
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    let json = tempfile::tempdir().unwrap();
    let bin = fake_glab(json.path(), "1.140.0", "exit 1");
    std::fs::write(json.path().join("status.json"), STATUS_JSON).unwrap();
    let p = run_probe(&bin, &[]).await;
    assert_eq!(
        (p.version.as_deref(), p.signed_in()),
        (Some("1.140.0"), Some(true))
    );
    assert_eq!(runs(json.path()), ["auth status --all --output json"]);
    assert_eq!(p.login_on("gitlab.lab.test").as_deref(), Some("lab-user"));
    assert!(
        hosts::known()
            .hosts(Forge::Gitlab)
            .contains(&"code.lab.test".to_string()),
        "the hosts glab knows are GitLab hosts"
    );

    // glab 1.100: its text, of every host.
    let text = tempfile::tempdir().unwrap();
    let bin = fake_glab(text.path(), "1.100.0", "exit 1");
    std::fs::write(text.path().join("status.txt"), STATUS_1_90).unwrap();
    let p = run_probe(&bin, &[]).await;
    assert_eq!(p.signed_in(), Some(true));
    assert_eq!(runs(text.path()), ["auth status --all"]);

    // glab 1.46 lists every host without `--all`, and doesn't know it.
    let old = tempfile::tempdir().unwrap();
    let bin = fake_glab(old.path(), "1.46.0", "exit 1");
    std::fs::write(old.path().join("status.noall"), "").unwrap();
    std::fs::write(old.path().join("status.txt"), STATUS_1_46).unwrap();
    let p = run_probe(&bin, &[]).await;
    assert_eq!(p.signed_in(), Some(true));
    assert_eq!(runs(old.path()), ["auth status"]);

    // A version glab doesn't tell plainly: JSON first, then its text after "unknown flag".
    let dev = tempfile::tempdir().unwrap();
    let bin = fake_glab(dev.path(), "DEV", "exit 1");
    std::fs::write(dev.path().join("status.nojson"), "").unwrap();
    std::fs::write(dev.path().join("status.txt"), "\nNo GitLab instances have been authenticated with glab. Run `glab auth login` to authenticate.\n").unwrap();
    let p = run_probe(&bin, &[]).await;
    assert_eq!((p.version.as_deref(), p.signed_in()), (None, Some(false)));
    assert_eq!(
        runs(dev.path()),
        ["auth status --all --output json", "auth status --all"]
    );

    // Unreadable output: glab couldn't tell.
    let broken = tempfile::tempdir().unwrap();
    let bin = fake_glab(broken.path(), "1.140.0", "exit 1");
    std::fs::write(broken.path().join("status.json"), "not json").unwrap();
    let p = run_probe(&bin, &[]).await;
    assert_eq!(p.signed_in(), None);
    assert_eq!(p.entries.unwrap_err().code, "glab_error");
}

#[cfg(unix)]
#[tokio::test]
async fn the_checklist_does_not_wait_for_a_slow_glab() {
    let _serial = SERIAL.lock().await;
    let td = tempfile::tempdir().unwrap();
    let bin = fake_glab(td.path(), "1.140.0", "exit 1");
    std::fs::write(td.path().join("status.json"), r#"{"hosts":[]}"#).unwrap();
    std::fs::write(td.path().join("status.sleep"), "1").unwrap();
    let t = Instant::now();
    assert!(
        probe(&bin, Some(Duration::from_millis(200)), None)
            .await
            .is_none(),
        "nothing cached yet"
    );
    assert!(t.elapsed() < Duration::from_millis(900));
    // A caller that waits gets the same run's answer, and then it is cached.
    let p = probe(&bin, None, None)
        .await
        .expect("the running look lands");
    assert_eq!(p.signed_in(), Some(false));
    let again = probe(&bin, Some(Duration::ZERO), None)
        .await
        .expect("cached");
    assert!(Arc::ptr_eq(&p, &again));
    assert_eq!(
        std::fs::read_to_string(td.path().join("status.runs"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[tokio::test]
async fn only_glabs_own_credential_helper_counts() {
    if resolve_bin("git").is_none() {
        eprintln!("git is not installed; skipped");
        return;
    }
    let td = tempfile::tempdir().unwrap();
    let cfg = td.path().join("gitconfig");
    let cfg_s = cfg.to_string_lossy().into_owned();
    let env = [("GIT_CONFIG_GLOBAL", cfg_s.as_str())];
    std::fs::write(&cfg, "[credential \"https://github.com\"]\n\thelper =\n\thelper = !/usr/bin/gh auth git-credential\n").unwrap();
    assert!(!credential_helper(&env).await, "gh's helper is not glab's");
    std::fs::write(&cfg, "[credential \"https://gitlab.com\"]\n\thelper =\n\thelper = !/home/u/.local/bin/glab auth git-credential\n").unwrap();
    assert!(credential_helper(&env).await);
}

/// The real glab, in a throwaway config: reaches gitlab.com's authorization page (glab contacts
/// nothing before the browser comes back), then cancels: nothing is stored. Needs port 7171 free.
/// `cargo test -p tf-hostd glab_real -- --ignored --nocapture`.
#[cfg(unix)]
#[tokio::test]
#[ignore = "runs the real glab"]
async fn glab_real_sign_in_reaches_the_authorization_page_and_cancels_cleanly() {
    let _serial = SERIAL.lock().await;
    let bin = resolve_bin("glab").expect("glab is installed");
    let td = tempfile::tempdir().unwrap();
    let dir = |name: &str| {
        let d = td.path().join(name);
        std::fs::create_dir_all(&d).unwrap();
        d.to_string_lossy().into_owned()
    };
    let (home, config, xdg_config, xdg_state, xdg_data, xdg_cache) = (
        dir("home"),
        dir("glab"),
        dir("xdg/config"),
        dir("xdg/state"),
        dir("xdg/data"),
        dir("xdg/cache"),
    );
    let git_cfg = td.path().join("gitconfig").to_string_lossy().into_owned();
    let env: Vec<(String, String)> = [
        ("HOME", home.as_str()),
        ("GLAB_CONFIG_DIR", config.as_str()),
        ("XDG_CONFIG_HOME", xdg_config.as_str()),
        ("XDG_STATE_HOME", xdg_state.as_str()),
        ("XDG_DATA_HOME", xdg_data.as_str()),
        ("XDG_CACHE_HOME", xdg_cache.as_str()),
        ("GIT_CONFIG_GLOBAL", git_cfg.as_str()),
        // glab treats empty as unset: a token in this environment must not sign anything in.
        ("GITLAB_TOKEN", ""),
        ("GITLAB_ACCESS_TOKEN", ""),
        ("OAUTH_TOKEN", ""),
        ("GITLAB_HOST", ""),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let extra: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let version = glab_version(&bin, &env_with(GLAB_ENV, &extra)).await;
    println!("glab {version:?}");
    let started = Instant::now();
    let flow = start_sign_in(Run {
        bin: bin.clone(),
        host: DEFAULT_HOST.into(),
        version,
        setup_git: true,
        shim: None,
        env,
        ctx: None,
    });
    let mut rev = None;
    let waiting = loop {
        let f = authflow::wait(&flow.flow_id, rev, Some(1000))
            .await
            .unwrap();
        if f.state.is_final() || f.url.is_some() || started.elapsed() > Duration::from_secs(20) {
            break f;
        }
        rev = Some(f.rev);
    };
    println!(
        "after {:?}: {:?} {:?} callback {:?} ({:?})",
        started.elapsed(),
        waiting.state,
        waiting.url,
        waiting.callback_port,
        waiting.message
    );
    assert_eq!(waiting.state, AuthFlowState::Waiting, "{waiting:?}");
    assert!(
        waiting
            .url
            .as_deref()
            .unwrap()
            .starts_with("https://gitlab.com/oauth/authorize?"),
        "{waiting:?}"
    );
    assert_eq!(
        (waiting.callback_port, waiting.paste),
        (Some(7171), AuthPaste::Fallback)
    );
    authflow::cancel(&flow.flow_id).unwrap();
    // glab's callback server is gone with it: the port is free again.
    let mut free = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if std::net::TcpListener::bind(("127.0.0.1", 7171)).is_ok() {
            free = true;
            break;
        }
    }
    assert!(free, "port 7171 is free again");
    assert_eq!(
        authflow::wait(&flow.flow_id, None, None)
            .await
            .unwrap()
            .state,
        AuthFlowState::Cancelled
    );
    let saved = std::fs::read_to_string(Path::new(&config).join("config.yml")).unwrap_or_default();
    assert!(!saved.contains("is_oauth2"), "nothing was stored");
    assert!(!Path::new(&git_cfg).exists(), "git was left alone");
}
