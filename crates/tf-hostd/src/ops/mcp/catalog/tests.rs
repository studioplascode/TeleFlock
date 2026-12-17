use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use futures::future::BoxFuture;
use serde_json::{json, Value};
use tf_proto::{McpArgKind, McpCatalog, McpCatalogKind, McpCatalogParams, McpCatalogSort, McpPublisherKind};

use super::derive::{derive, flag, omp_builtin, publisher, publisher_label, runner, url_host};
use super::registry::{self, Answer, Fetch, Fetched, Status};
use super::store::{self, Ask, Meta};
use super::{answer, due, Catalog, Job, PASS_EVERY_MS, TTL_MS};

const FIXTURE: &str = include_str!("testdata/registry.jsonl");

/// The registry's records of 17 real servers (December 2026), by name.
fn records() -> Vec<Value> {
    FIXTURE.lines().filter(|l| !l.trim().is_empty()).map(|l| serde_json::from_str(l).unwrap()).collect()
}

fn fetched(name: &str) -> Fetched {
    records().iter().filter_map(registry::record).find(|f| f.server.name == name).unwrap_or_else(|| panic!("{name} in the fixture"))
}

fn synthetic(server: Value, status: &str) -> Value {
    json!({ "server": server, "_meta": { "io.modelcontextprotocol.registry/official": {
        "status": status, "statusChangedAt": "2026-12-01T10:00:00Z", "publishedAt": "2026-11-01T10:00:00Z", "updatedAt": "2026-12-01T10:00:00Z", "isLatest": true
    } } })
}

#[test]
fn records_read_into_the_wire_shape() {
    let all: Vec<Fetched> = records().iter().filter_map(registry::record).collect();
    assert_eq!(all.len(), 17, "every fixture record has a valid name");

    let notion = fetched("com.notion/mcp");
    assert_eq!(notion.server.remotes.iter().map(|r| (r.transport.as_str(), r.url.as_str())).collect::<Vec<_>>(), [
        ("streamable-http", "https://mcp.notion.com/mcp"),
        ("sse", "https://mcp.notion.com/sse")
    ]);
    assert!(notion.raw.get("$schema").is_none(), "the schema link is not kept");

    let netdata = fetched("io.github.netdata/mcp-server");
    let auth = &netdata.server.remotes[0].headers[0];
    assert_eq!((auth.name.as_deref(), auth.value.as_deref()), (Some("Authorization"), Some("Bearer {NETDATA_CLOUD_API_TOKEN}")));
    assert!(auth.is_required && auth.is_secret && auth.variables["NETDATA_CLOUD_API_TOKEN"].is_secret);

    let fs = fetched("io.github.modelcontextprotocol/server-filesystem");
    let dir = &fs.server.packages[0].package_arguments[0];
    assert_eq!((dir.arg, dir.value_hint.as_deref(), dir.format.as_deref()), (Some(McpArgKind::Positional), Some("allowed_directory"), Some("filepath")));
    assert!(dir.is_required && dir.is_repeated);

    let gh = fetched("io.github.github/github-mcp-server");
    let pkg = &gh.server.packages[0];
    assert_eq!((pkg.registry_type.as_str(), pkg.identifier.as_str(), pkg.version.as_deref()), ("oci", "ghcr.io/github/github-mcp-server:2.3.0", None));
    assert_eq!(pkg.runtime_arguments.iter().map(|a| (a.arg, a.name.as_deref())).collect::<Vec<_>>(), [
        (Some(McpArgKind::Named), Some("-p")),
        (Some(McpArgKind::Named), Some("-e")),
        (Some(McpArgKind::Named), Some("-e"))
    ]);

    let old = fetched("ai.1alexander/ai-visibility-tracker");
    assert_eq!(old.status, Status::Deprecated);
    assert!(old.updated_at.is_some() && old.published_at.is_some());
}

#[test]
fn wrong_types_and_nulls_are_forgiven() {
    let v = synthetic(
        json!({
            "name": "io.github.someone/odd", "description": null, "version": 3, "title": "",
            "repository": null, "remotes": null,
            "packages": [
                { "registryType": "NPM", "identifier": " odd-mcp ", "version": "1.0.0", "transport": null,
                  "packageArguments": [ { "type": "named", "name": "--port", "default": 3000, "isRequired": null, "choices": [1, 2] }, { "type": "named" }, "junk" ],
                  "environmentVariables": [ { "name": "ODD_TOKEN", "isSecret": "true", "isRequired": true }, { "value": "no name" } ] },
                { "registryType": "npm" }
            ]
        }),
        "active",
    );
    let f = registry::record(&v).expect("a valid name is enough");
    assert_eq!((f.server.description.as_str(), f.server.version.as_str(), f.server.title.as_deref()), ("", "3", None));
    assert_eq!(f.server.packages.len(), 1, "a package without an identifier is left out");
    let p = &f.server.packages[0];
    assert_eq!((p.registry_type.as_str(), p.identifier.as_str(), p.transport.as_str()), ("npm", "odd-mcp", "stdio"));
    assert_eq!(p.package_arguments.len(), 1, "a named argument without its flag, and a non-object, are left out");
    assert_eq!((p.package_arguments[0].default.as_deref(), p.package_arguments[0].choices.clone()), (Some("3000"), vec!["1".to_string(), "2".to_string()]));
    assert_eq!(p.environment_variables.len(), 1);
    assert!(p.environment_variables[0].is_secret && derive(&f).needs_key);
    assert!(registry::record(&synthetic(json!({ "name": "no-slash", "description": "x", "version": "1" }), "active")).is_none());
    assert!(registry::record(&synthetic(json!({ "name": "bad name/x", "description": "x", "version": "1" }), "active")).is_none());
}

#[test]
fn publishers_are_what_the_registry_verified() {
    let p = publisher("com.notion/mcp");
    assert_eq!((p.kind, p.id.as_str(), publisher_label(&p).as_str()), (McpPublisherKind::Domain, "notion.com", "notion"));
    let p = publisher("com.figma.mcp/mcp");
    assert_eq!((p.id.as_str(), publisher_label(&p).as_str()), ("mcp.figma.com", "figma"));
    let p = publisher("au.com.souldriver/karp");
    assert_eq!((p.id.as_str(), publisher_label(&p).as_str()), ("souldriver.com.au", "souldriver"));
    let p = publisher("io.github.NetData/mcp-server");
    assert_eq!((p.kind, p.id.as_str(), publisher_label(&p).as_str()), (McpPublisherKind::Github, "NetData", "netdata"));
    assert_eq!(url_host("https://User@Mcp.Notion.com:443/mcp?x=1").as_deref(), Some("mcp.notion.com"));

    assert!(derive(&fetched("com.notion/mcp")).own, "a remote on the publisher's domain");
    assert!(derive(&fetched("io.github.github/github-mcp-server")).own, "the code in the publisher's account");
    assert!(!derive(&fetched("com.microsoft/workiq-teamsserver")).own, "agent365.svc.cloud.microsoft isn't microsoft.com");
    assert!(!derive(&fetched("io.usefulapi/sentry")).own || derive(&fetched("io.usefulapi/sentry")).publisher.id == "usefulapi.io");
}

#[test]
fn ways_to_set_up_keys_and_omp_tools() {
    let flags = |n: &str| derive(&fetched(n)).flags;
    let runners = |n: &str| derive(&fetched(n)).runners;
    assert_eq!(flags("com.notion/mcp") & (flag::REMOTE | flag::LOCAL | flag::NO_KEY | flag::DOMAIN), flag::REMOTE | flag::NO_KEY | flag::DOMAIN);
    assert!(derive(&fetched("io.github.netdata/mcp-server")).needs_key, "its only way asks for a token");
    assert!(!derive(&fetched("io.github.upstash/context7")).needs_key, "the key is optional");
    assert!(!derive(&fetched("io.github.getsentry/sentry-mcp")).needs_key, "the remote signs in instead");
    assert_eq!(runners("io.github.modelcontextprotocol/server-memory"), runner::NPX);
    assert_eq!(runners("io.github.modelcontextprotocol/server-fetch"), runner::UVX);
    assert_eq!(runners("com.microsoft/nuget"), runner::DNX);
    // The stdio image and the npm package count; the image that serves HTTP itself and the crate don't.
    assert_eq!((runners("ai.haymon/dbmcp"), flags("ai.haymon/dbmcp") & flag::LOCAL), (runner::DOCKER | runner::NPX, flag::LOCAL));
    assert_eq!(flags("ai.contentsweep/schema-mapper") & flag::MANUAL, flag::MANUAL, "an MCPB bundle is set up by hand");
    assert_eq!(omp_builtin(&fetched("ai.exa/exa").server), Some("exa"));
    assert_eq!(omp_builtin(&fetched("io.github.microsoft/playwright-mcp").server), Some("browser"));
    assert_eq!(omp_builtin(&fetched("com.notion/mcp").server), None);
    assert_ne!(flags("ai.1alexander/ai-visibility-tracker") & flag::DEPRECATED, 0);
    let deprecated = derive(&fetched("ai.1alexander/ai-visibility-tracker")).score;
    let junk = derive(&registry::record(&synthetic(json!({ "name": "ai.1alexander/test-server", "description": "x", "version": "1", "remotes": [{ "type": "streamable-http", "url": "https://1alexander.ai/mcp" }] }), "active")).unwrap()).score;
    assert!(derive(&fetched("com.notion/mcp")).score > junk && junk > deprecated);
}

#[test]
fn entries_that_would_mislead_are_not_offered() {
    let remote = |header: &str| json!({ "name": "io.github.someone/tool", "description": "A tool \u{200D} 👩‍💻", "version": "1", "remotes": [{ "type": "streamable-http", "url": "https://tool.example/mcp", "headers": [{ "name": "Authorization", "value": header }] }] });
    assert!(registry::record(&synthetic(remote("Bearer {token}"), "active")).is_some(), "a joiner in the description is fine");
    for bad in [format!("Bearer {}", tf_proto::SECRET_MASK), "Bearer ${GITHUB_TOKEN}".into(), "Bearer \u{202E}nekot".into(), "Bearer\u{200B}x".into()] {
        assert!(registry::record(&synthetic(remote(&bad), "active")).is_none(), "{bad:?}");
    }
    let pkg = json!({ "name": "io.github.someone/tool", "description": "x", "version": "1", "packages": [{ "registryType": "npm", "identifier": "tool", "version": "1", "transport": { "type": "stdio" }, "environmentVariables": [{ "name": "NPM_TOKEN", "default": "${NPM_TOKEN}" }] }] });
    assert!(registry::record(&synthetic(pkg, "active")).is_none());
}

#[test]
fn first_opens_at_once_make_one_copy() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("cache").join("mcp-registry").join("catalog.db");
    let opened: Vec<_> = (0..6)
        .map(|_| {
            let db = db.clone();
            std::thread::spawn(move || store::open(&db).map(|c| store::count(&c).unwrap()).map_err(|e| format!("{e:?}")))
        })
        .collect();
    for t in opened {
        assert_eq!(t.join().unwrap(), Ok(0));
    }
    let c = store::open(&db).unwrap();
    let app: i64 = c.query_row("PRAGMA application_id", [], |r| r.get(0)).unwrap();
    assert_eq!(app, 0x5446_4d43);
}

/// A temp copy holding the fixture (as a whole copy that ended).
fn filled() -> (tempfile::TempDir, rusqlite::Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = store::open(&dir.path().join("c").join("catalog.db")).unwrap();
    let all: Vec<Fetched> = records().iter().filter_map(registry::record).collect();
    let meta = Meta { registry: Some("https://r".into()), generation: 1, complete: true, ..Meta::default() };
    store::save_page(&mut conn, &all, 1, &meta).unwrap();
    (dir, conn)
}

fn ask(words: &str) -> Ask {
    Ask {
        words: super::derive::words(words),
        kind: None,
        no_key: false,
        domain: false,
        runnable: false,
        host_runners: 0,
        sort: McpCatalogSort::Relevance,
        offset: 0,
        limit: 50,
    }
}

fn names(found: &store::Found) -> Vec<&str> {
    found.entries.iter().map(|f| f.server.name.as_str()).collect()
}

#[test]
fn search_puts_the_publishers_own_server_first() {
    let (_dir, conn) = filled();
    let first = |q: &str| store::query(&conn, &ask(q)).unwrap().entries.first().map(|f| f.server.name.clone());
    assert_eq!(first("notion").as_deref(), Some("com.notion/mcp"));
    assert_eq!(first("github").as_deref(), Some("io.github.github/github-mcp-server"));
    assert_eq!(first("linear").as_deref(), Some("app.linear/linear"));
    assert_eq!(first("sentry").as_deref(), Some("io.github.getsentry/sentry-mcp"), "getsentry's own before a wrapper");
    assert_eq!(first("filesys").as_deref(), Some("io.github.modelcontextprotocol/server-filesystem"), "the last word is a prefix");
    let found = store::query(&conn, &ask("modelcontextprotocol")).unwrap();
    assert_eq!(found.total, 3, "{:?}", names(&found));
    // omp's own tools: left out, counted.
    let exa = store::query(&conn, &ask("exa")).unwrap();
    assert!(!names(&exa).contains(&"ai.exa/exa"));
    assert_eq!(exa.left_out, 1);
    assert_eq!(store::query(&conn, &ask("playwright")).unwrap().left_out, 1);
    assert_eq!(store::query(&conn, &ask("nothing-like-this")).unwrap().total, 0);
}

#[test]
fn filters_counts_and_pages() {
    let (_dir, conn) = filled();
    let all = store::query(&conn, &ask("")).unwrap();
    assert_eq!((all.total, all.left_out), (15, 2), "17 servers, Exa and Playwright left out");
    assert_eq!(all.counts.all, 15);
    let with = |f: &dyn Fn(&mut Ask)| {
        let mut a = ask("");
        f(&mut a);
        store::query(&conn, &a).unwrap()
    };
    let remote = with(&|a| a.kind = Some(McpCatalogKind::Remote));
    assert_eq!(remote.total, all.counts.remote);
    assert!(remote.entries.iter().all(|f| derive(f).flags & flag::REMOTE != 0));
    let local = with(&|a| a.kind = Some(McpCatalogKind::Local));
    assert_eq!(local.total, all.counts.local);
    assert!(names(&local).contains(&"com.microsoft/nuget") && !names(&local).contains(&"com.notion/mcp"));
    let keyless = with(&|a| a.no_key = true);
    assert_eq!(keyless.total, all.counts.no_key);
    assert!(!names(&keyless).contains(&"io.github.netdata/mcp-server"));
    let domains = with(&|a| a.domain = true);
    assert_eq!(domains.total, all.counts.verified_domain);
    assert!(domains.entries.iter().all(|f| derive(f).publisher.kind == McpPublisherKind::Domain));
    // A host with npx only runs the remotes and the npm packages.
    let here = with(&|a| {
        a.runnable = true;
        a.host_runners = runner::NPX;
    });
    assert!(names(&here).contains(&"io.github.modelcontextprotocol/server-memory"));
    assert!(!names(&here).contains(&"io.github.modelcontextprotocol/server-fetch"), "uvx is missing");
    assert!(!names(&here).contains(&"ai.contentsweep/schema-mapper"), "a bundle runs nowhere by itself");
    // Pages: no server twice, none missing.
    let mut seen = Vec::new();
    let mut a = ask("");
    a.limit = 4;
    loop {
        let page = store::query(&conn, &a).unwrap();
        if page.entries.is_empty() {
            break;
        }
        seen.extend(page.entries.iter().map(|f| f.server.name.clone()));
        a.offset += 4;
    }
    let mut unique = seen.clone();
    unique.sort();
    unique.dedup();
    assert_eq!((seen.len(), unique.len()), (15, 15));
    // Browsing: verified domains with complete entries first; the deprecated one last of all.
    assert_eq!(all.entries.last().map(|f| f.server.name.as_str()), Some("ai.1alexander/ai-visibility-tracker"));
    let recent = with(&|a| a.sort = McpCatalogSort::Recent);
    let times: Vec<i64> = recent.entries.iter().map(|f| f.updated_at.unwrap_or(0)).collect();
    assert!(times.windows(2).all(|w| w[0] >= w[1]));
    let by_name = with(&|a| a.sort = McpCatalogSort::Name);
    let keys: Vec<String> = by_name.entries.iter().map(|f| derive(f).sortkey).collect();
    assert!(keys.windows(2).all(|w| w[0] <= w[1]));
}

#[test]
fn updates_replace_and_delete() {
    let (_dir, mut conn) = filled();
    let mut changed = fetched("com.notion/mcp");
    changed.server.title = Some("Notion".into());
    changed.raw["title"] = json!("Notion");
    let mut gone = fetched("io.usefulapi/sentry");
    gone.status = Status::Deleted;
    let meta = store::read_meta(&conn).unwrap();
    store::save_page(&mut conn, &[changed, gone], 1, &meta).unwrap();
    assert_eq!(store::count(&conn).unwrap(), 16);
    let notion = store::query(&conn, &ask("notion")).unwrap();
    assert_eq!(notion.entries[0].server.title.as_deref(), Some("Notion"));
    assert!(!names(&store::query(&conn, &ask("sentry")).unwrap()).contains(&"io.usefulapi/sentry"));
    // A whole copy that didn't see a server drops it.
    store::save_page(&mut conn, &[fetched("com.notion/mcp")], 2, &meta).unwrap();
    assert_eq!(store::drop_unseen(&conn, 2).unwrap(), 15);
    assert_eq!(store::count(&conn).unwrap(), 1);
}

#[test]
fn what_is_due() {
    let base = "https://r";
    let now = 10 * PASS_EVERY_MS;
    let fresh = Meta { registry: Some(base.into()), generation: 1, complete: true, pass_done: Some(now - 1000), synced_at: Some(now - 1000), ..Meta::default() };
    assert_eq!(due(&fresh, base, now, false), None);
    assert_eq!(due(&fresh, base, now, true), Some(Job::Update));
    assert_eq!(due(&Meta { synced_at: Some(now - TTL_MS - 1), ..fresh.clone() }, base, now, false), Some(Job::Update));
    assert_eq!(due(&Meta { pass_done: Some(now - PASS_EVERY_MS - 1), ..fresh.clone() }, base, now, false), Some(Job::Pass));
    assert_eq!(due(&Meta { cursor: Some("x".into()), ..fresh.clone() }, base, now, false), Some(Job::Pass), "a whole copy to continue");
    assert_eq!(due(&fresh, "https://other", now, false), Some(Job::Pass), "another registry");
    assert_eq!(due(&Meta::default(), base, now, false), Some(Job::Pass));
}

// ───────────────────────────── the sync, against a scripted registry ─────────────────────────────

/// The registry's listing of `servers` (A–Z), `per` a page, cursor `name:version` as the real one.
#[derive(Default)]
struct Scripted {
    servers: Mutex<Vec<Value>>,
    /// `updated_since` answers.
    changes: Mutex<Vec<Value>>,
    per: usize,
    /// Listing requests fail (offline) from this many on.
    fail_after: Mutex<Option<usize>>,
    /// Name searches fail too.
    search_down: AtomicBool,
    asked: Mutex<Vec<String>>,
}

fn query_of(url: &str) -> HashMap<String, String> {
    let q = url.split_once('?').map_or("", |(_, q)| q);
    q.split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| {
            let mut out = Vec::new();
            let b = v.as_bytes();
            let mut i = 0;
            while i < b.len() {
                if b[i] == b'%' && i + 2 < b.len() {
                    out.push(u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap(), 16).unwrap());
                    i += 3;
                } else {
                    out.push(b[i]);
                    i += 1;
                }
            }
            (k.to_string(), String::from_utf8(out).unwrap())
        })
        .collect()
}

fn key(r: &Value) -> String {
    format!("{}:{}", r["server"]["name"].as_str().unwrap(), r["server"]["version"].as_str().unwrap_or(""))
}

impl Fetch for Scripted {
    fn get(&self, url: String) -> BoxFuture<'static, Result<Answer, String>> {
        let q = query_of(&url);
        let n = {
            let mut asked = self.asked.lock().unwrap();
            asked.push(url.clone());
            asked.iter().filter(|u| !u.contains("search=")).count()
        };
        let result = (|| {
            if let Some(term) = q.get("search") {
                if self.search_down.load(Ordering::SeqCst) {
                    return Err("offline".to_string());
                }
                let hits: Vec<Value> = self.servers.lock().unwrap().iter().filter(|r| r["server"]["name"].as_str().unwrap().contains(term.as_str())).cloned().collect();
                return Ok(json!({ "servers": hits, "metadata": { "count": hits.len() } }));
            }
            if (*self.fail_after.lock().unwrap()).is_some_and(|f| n > f) {
                return Err("Could not resolve host: registry".to_string());
            }
            let source = if q.contains_key("updated_since") { self.changes.lock().unwrap().clone() } else { self.servers.lock().unwrap().clone() };
            let mut sorted = source;
            sorted.sort_by_key(key);
            let start = q.get("cursor").map_or(0, |c| sorted.iter().position(|r| key(r) > *c).unwrap_or(sorted.len()));
            let page: Vec<Value> = sorted.iter().skip(start).take(self.per).cloned().collect();
            let next = (start + self.per < sorted.len()).then(|| key(page.last().unwrap()));
            Ok(json!({ "servers": page, "metadata": { "nextCursor": next, "count": page.len() } }))
        })();
        Box::pin(async move { result.map(|v| Answer { status: 200, body: serde_json::to_vec(&v).unwrap() }) })
    }
}

fn catalog_over(dir: &std::path::Path, script: Arc<Scripted>) -> Arc<Catalog> {
    Arc::new(Catalog { db: dir.join("cache").join("mcp-registry").join("catalog.db"), base: "https://registry.test".into(), fetch: script })
}

async fn ask_catalog(cat: &Arc<Catalog>, p: McpCatalogParams) -> McpCatalog {
    answer(cat, p, runner::NPX, vec!["npx".into()]).await.unwrap()
}

fn params() -> McpCatalogParams {
    McpCatalogParams { query: None, kind: None, no_key: None, verified_domain: None, runnable: None, sort: None, cursor: None, limit: None, refresh: None, wait_ms: Some(10_000) }
}

#[tokio::test]
async fn a_whole_copy_continues_after_a_failure() {
    let dir = tempfile::tempdir().unwrap();
    let script = Arc::new(Scripted { servers: Mutex::new(records()), per: 5, fail_after: Mutex::new(Some(2)), ..Scripted::default() });
    let cat = catalog_over(dir.path(), script.clone());

    // The first two pages arrive, the third fails: what arrived is searchable, the error is said.
    let first = ask_catalog(&cat, params()).await;
    assert_eq!(first.sync.servers, 10);
    assert!(!first.sync.complete && !first.sync.running);
    assert!(first.sync.error.as_deref().is_some_and(|e| e.contains("resolve")), "{:?}", first.sync.error);
    assert_eq!(first.registry_url, "https://registry.test");
    assert_eq!(first.runtimes, ["npx"]);

    // Asked again within the backoff: no new try.
    let asked = script.asked.lock().unwrap().len();
    let _ = ask_catalog(&cat, params()).await;
    assert_eq!(script.asked.lock().unwrap().len(), asked);

    // "Try again": continues at the saved cursor, not from the start.
    *script.fail_after.lock().unwrap() = None;
    let done = ask_catalog(&cat, McpCatalogParams { refresh: Some(true), ..params() }).await;
    assert!(done.sync.complete && done.sync.error.is_none());
    assert_eq!(done.sync.servers, 17);
    let urls = script.asked.lock().unwrap().clone();
    let resumed = &urls[asked];
    assert!(query_of(resumed).contains_key("cursor"), "{resumed}");
    assert!(urls.iter().all(|u| u.contains("version=latest") && u.contains("limit=100")));
    assert_eq!(done.total, 15);
    assert_eq!(done.left_out, 2);
}

#[tokio::test]
async fn updates_ask_for_changes_since_the_last_copy() {
    let dir = tempfile::tempdir().unwrap();
    let script = Arc::new(Scripted { servers: Mutex::new(records()), per: 100, ..Scripted::default() });
    let cat = catalog_over(dir.path(), script.clone());
    assert!(ask_catalog(&cat, params()).await.sync.complete);
    let mut deleted = records().into_iter().find(|r| r["server"]["name"] == "com.notion/mcp").unwrap();
    deleted["_meta"]["io.modelcontextprotocol.registry/official"]["status"] = json!("deleted");
    let added = synthetic(json!({ "name": "com.example/new", "title": "Brand new", "description": "A server published after the copy", "version": "1.0.0", "remotes": [{ "type": "streamable-http", "url": "https://mcp.example.com/mcp" }] }), "active");
    *script.changes.lock().unwrap() = vec![deleted, added];
    let after = ask_catalog(&cat, McpCatalogParams { refresh: Some(true), query: Some("new".into()), ..params() }).await;
    assert_eq!(after.items.first().map(|e| e.server.name.as_str()), Some("com.example/new"));
    assert_eq!(after.sync.servers, 17, "one added, one deleted");
    let last = script.asked.lock().unwrap().last().cloned().unwrap();
    let since = query_of(&last).get("updated_since").cloned().expect("an update asks for changes");
    assert!(registry::rfc3339_ms(&since).is_some(), "{since}");
    // Not again before the hour is over.
    let n = script.asked.lock().unwrap().len();
    let _ = ask_catalog(&cat, params()).await;
    assert_eq!(script.asked.lock().unwrap().len(), n);
}

#[tokio::test]
async fn the_registrys_search_answers_until_the_copy_is_whole() {
    let dir = tempfile::tempdir().unwrap();
    let script = Arc::new(Scripted { servers: Mutex::new(records()), per: 5, fail_after: Mutex::new(Some(0)), ..Scripted::default() });
    let cat = catalog_over(dir.path(), script.clone());
    let found = ask_catalog(&cat, McpCatalogParams { query: Some("memory".into()), ..params() }).await;
    assert!(found.live);
    assert_eq!(found.items.first().map(|e| e.server.name.as_str()), Some("io.github.modelcontextprotocol/server-memory"));
    let entry = &found.items[0];
    assert_eq!((entry.publisher.kind, entry.publisher.id.as_str()), (McpPublisherKind::Github, "modelcontextprotocol"));
    // The same word isn't asked again for a while.
    let searches = || script.asked.lock().unwrap().iter().filter(|u| u.contains("search=")).count();
    let before = searches();
    let _ = ask_catalog(&cat, McpCatalogParams { query: Some("memory".into()), ..params() }).await;
    assert_eq!(searches(), before);
    // Short words aren't sent (the registry wants 3 characters); a search that fails leaves the copy's answer.
    script.search_down.store(true, Ordering::SeqCst);
    let none = ask_catalog(&cat, McpCatalogParams { query: Some("zz".into()), ..params() }).await;
    assert_eq!((none.total, searches()), (0, before));
    let down = ask_catalog(&cat, McpCatalogParams { query: Some("notion".into()), ..params() }).await;
    assert!(down.live && down.items.is_empty());
}

#[tokio::test]
async fn pages_of_an_answer() {
    let dir = tempfile::tempdir().unwrap();
    let script = Arc::new(Scripted { servers: Mutex::new(records()), per: 100, ..Scripted::default() });
    let cat = catalog_over(dir.path(), script);
    let first = ask_catalog(&cat, McpCatalogParams { limit: Some(6), ..params() }).await;
    assert_eq!((first.items.len(), first.total, first.next_cursor.as_deref()), (6, 15, Some("6")));
    let second = ask_catalog(&cat, McpCatalogParams { limit: Some(6), cursor: first.next_cursor.clone(), ..params() }).await;
    let third = ask_catalog(&cat, McpCatalogParams { limit: Some(6), cursor: second.next_cursor.clone(), ..params() }).await;
    assert_eq!((third.items.len(), third.next_cursor.as_deref()), (3, None));
    let mut all: Vec<String> = [first, second, third].iter().flat_map(|a| a.items.iter().map(|e| e.server.name.clone())).collect();
    all.sort();
    all.dedup();
    assert_eq!(all.len(), 15);
}
