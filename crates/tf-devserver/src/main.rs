use std::path::PathBuf;
use std::sync::Arc;

use clap::Parser;
use tf_client::{Engine, EngineConfig};
use tf_devserver::access::{self, Access};
use tf_devserver::{DevPlatform, Keepalive, router, serve};

/// Holds the access token when no `--token-file` does.
const TOKEN_VAR: &str = "TF_DEVSERVER_TOKEN";

/// WebSocket bridge exposing the TeleFlock app core to a browser, plus the built UI.
#[derive(Parser, Debug)]
#[command(name = "tf-devserver", version)]
struct Args {
    /// Address to listen on. Non-loopback addresses need --allow-remote.
    #[arg(long, default_value = "127.0.0.1:7420")]
    bind: String,
    /// Allow listening on a non-loopback address. Anyone who can reach it and has the token
    /// controls every host.
    #[arg(long)]
    allow_remote: bool,
    /// File with the access token for /ws, at least 22 chars of [A-Za-z0-9_-], that only you can
    /// read. Default: the variable TF_DEVSERVER_TOKEN, else a random token per launch.
    #[arg(long, value_name = "FILE")]
    token_file: Option<PathBuf>,
    /// Extra accepted Host header: `name` (any port) or `name:port`. Repeatable. The bind
    /// address, localhost and loopback IPs on the bound port are always accepted.
    #[arg(long = "allow-host", value_name = "NAME[:PORT]")]
    allow_hosts: Vec<String>,
    /// Extra Origin allowed to open /ws (e.g. `http://localhost:5173` for a `vite dev` UI using
    /// `?core=`). Repeatable. The served origin is always allowed.
    #[arg(long = "allow-origin", value_name = "ORIGIN")]
    allow_origins: Vec<String>,
    /// App data directory (hosts.json, settings.json, cache/).
    #[arg(long)]
    data_dir: PathBuf,
    /// Serve this directory (the built UI, `dist/`) with an index.html SPA fallback.
    #[arg(long = "static")]
    static_dir: Option<PathBuf>,
    /// Deploy this tf-hostd instead of the embedded ones (a binary, or a dist dir of
    /// `<triple>/tf-hostd`).
    #[arg(long)]
    hostd_bin: Option<PathBuf>,
}

fn fail(msg: impl std::fmt::Display) -> ! {
    eprintln!("tf-devserver: {msg}");
    std::process::exit(2);
}

fn main() -> std::io::Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let args = Args::parse();
    // Never on the command line, which every account of this computer can read. The variable goes:
    // tf-hostd, its agents and the browser inherit this process's environment.
    let var = std::env::var(TOKEN_VAR);
    // SAFETY: no other thread runs yet, the runtime starts its own below.
    unsafe { std::env::remove_var(TOKEN_VAR) };
    let token = match (&args.token_file, var) {
        (Some(f), _) => access::read_token(f).unwrap_or_else(|e| fail(e)),
        (None, Ok(t)) => t,
        (None, Err(_)) => access::generate_token().unwrap_or_else(|e| fail(format!("cannot generate a token: {e}"))),
    };
    tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(run(args, token))
}

async fn run(args: Args, token: String) -> std::io::Result<()> {
    if let Some(dir) = &args.static_dir
        && !dir.join("index.html").is_file()
    {
        log::warn!("{} has no index.html (build the UI with `bun run build`)", dir.display());
    }
    let listener = tokio::net::TcpListener::bind(&args.bind).await?;
    let addr = listener.local_addr()?;
    if let Err(e) = access::check_bind(addr, args.allow_remote) {
        fail(e);
    }
    let access = Access::new(token, addr, &args.allow_hosts, &args.allow_origins).unwrap_or_else(|e| fail(e));
    if !addr.ip().is_loopback() {
        log::warn!("listening on {addr}: every client that can reach it and has the token controls your hosts");
    }

    let (engine, startup_events) = Engine::start(
        EngineConfig {
            data_dir: args.data_dir.clone(),
            platform_name: std::env::consts::OS.to_string(),
            client_app: "teleflock-devserver".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            hostd_bins_override: args.hostd_bin.clone(),
        },
        Arc::new(DevPlatform),
    )
    .await;
    // WS clients use `subscribe_with_replay`; don't retain an unread receiver.
    drop(startup_events);
    // The TeleFlock Browser's DevTools take WebSockets from the served page (and the pages of
    // --allow-origin) besides the app's own origins.
    let mut origins = vec![format!("http://{addr}")];
    if addr.ip().is_loopback() {
        let port = addr.port();
        origins.extend([format!("http://localhost:{port}"), format!("http://127.0.0.1:{port}"), format!("http://[::1]:{port}")]);
    }
    origins.extend(args.allow_origins.iter().cloned());
    engine.allow_browser_origins(origins);
    log::info!("tf-devserver data {}", args.data_dir.display());
    let tok = access.token();
    println!("tf-devserver on http://{addr}/?token={tok} (ws://{addr}/ws?token={tok})");
    let app = router(engine.clone(), args.static_dir, access, Keepalive::default());
    tokio::select! {
        r = serve(listener, app) => r?,
        _ = tokio::signal::ctrl_c() => log::info!("shutting down"),
        _ = terminated() => log::info!("terminated; shutting down"),
    }
    engine.shutdown().await;
    Ok(())
}

/// SIGTERM (Unix): shut down like on Ctrl+C, so the browser stops with the server.
async fn terminated() {
    #[cfg(unix)]
    if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        s.recv().await;
        return;
    }
    std::future::pending::<()>().await
}
