//! Addresses nothing in the browser opens once an agent was attached, until the browser starts
//! anew: TeleFlock's own pages (the origins whose pages may open the browser's DevTools,
//! `Browser::origins`) and the DevTools port itself. A page with such an origin, the real one or
//! one an agent made up by answering its request, reaches the browser's own DevTools and with them
//! every tab and every file the browser can read or write; in TeleFlock's own page an agent could
//! also answer its requests for the user.
//!
//! Kept in three places, so no way of getting there is left to a guess about what the agent does:
//! * its commands that name such an address are refused, and what it intercepts (`Fetch`) never
//!   includes a request for one (`filter.rs`, `http.rs`);
//! * the browser itself fails every request for one, whatever leads there: a redirect, a script, a
//!   link, a frame, a request an agent sent elsewhere (`monitor.rs`);
//! * a page the browser reported at one all the same (open before the agent came) does not exist
//!   for agents until it closes (`registry.rs`).

use serde_json::{Value, json};
use url::{Host, Origin, Url};

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct OffLimits(Vec<Place>);

#[derive(Clone, Debug, PartialEq)]
struct Place {
    at: At,
    port: u16,
}

#[derive(Clone, Debug, PartialEq)]
enum At {
    /// This device, whatever it is called ([`this_device`]).
    Loopback,
    /// This device by any of its addresses (what listens on all of them): any IP address counts.
    AnyAddress,
    /// This host only.
    Host(Host<String>),
}

/// Host and port of the origin a page at `url` has (a blob's: of the address in it); `None` when it
/// has none of its own (`about:blank`, `data:`, an app's own scheme).
fn origin(url: &str) -> Option<(Host<String>, u16)> {
    match Url::parse(url).ok()?.origin() {
        Origin::Tuple(_, Host::Domain(d), port) => Some((Host::Domain(d.trim_end_matches('.').to_string()), port)),
        Origin::Tuple(_, host, port) => Some((host, port)),
        Origin::Opaque(_) => None,
    }
}

/// `host` leads to this device: `localhost` and every name under it (the browser never asks DNS for
/// those), a loopback address, or the unspecified one, which connects here too.
fn this_device(host: &Host<String>) -> bool {
    match host {
        Host::Domain(d) => d == "localhost" || d.ends_with(".localhost"),
        Host::Ipv4(a) => a.is_loopback() || a.is_unspecified(),
        Host::Ipv6(a) => a.is_loopback() || a.is_unspecified() || a.to_ipv4_mapped().is_some_and(|a| a.is_loopback() || a.is_unspecified()),
    }
}

impl Place {
    fn holds(&self, host: &Host<String>, port: u16) -> bool {
        self.port == port
            && match &self.at {
                At::Loopback => this_device(host),
                At::AnyAddress => this_device(host) || !matches!(host, Host::Domain(_)),
                At::Host(h) => h == host,
            }
    }
}

impl OffLimits {
    /// The pages of `origins` and the DevTools port.
    pub fn new(origins: &[String], devtools: u16) -> OffLimits {
        let mut places = vec![Place { at: At::Loopback, port: devtools }];
        for (host, port) in origins.iter().filter_map(|o| origin(o)) {
            let at = match host {
                Host::Ipv4(a) if a.is_unspecified() => At::AnyAddress,
                Host::Ipv6(a) if a.is_unspecified() => At::AnyAddress,
                // A name of its own (`tauri.localhost`): the user's server on that port is not it.
                Host::Domain(d) if d != "localhost" => At::Host(Host::Domain(d)),
                h if this_device(&h) => At::Loopback,
                h => At::Host(h),
            };
            let place = Place { at, port };
            if !places.contains(&place) {
                places.push(place);
            }
        }
        OffLimits(places)
    }

    /// `url` is one of them.
    pub fn covers(&self, url: &str) -> bool {
        origin(url).is_some_and(|(host, port)| self.0.iter().any(|p| p.holds(&host, port)))
    }

    /// `Fetch.enable` patterns every request [`Self::covers`] covers matches: what the browser asks
    /// about (a few other requests match too).
    pub fn patterns(&self) -> Vec<Value> {
        let mut urls: Vec<String> = self
            .0
            .iter()
            .map(|p| match (&p.at, p.port) {
                (At::Host(h), _) => format!("*{h}*"),
                // An address does not name its scheme's own port.
                (_, 80) => "http://*".into(),
                (_, 443) => "https://*".into(),
                (_, port) => format!("*:{port}/*"),
            })
            .collect();
        urls.sort();
        urls.dedup();
        urls.into_iter().map(|u| json!({ "urlPattern": u })).collect()
    }
}
