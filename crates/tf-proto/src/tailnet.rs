//! Tailscale in TeleFlock (Android): the app's own userspace Tailscale node, which Tailscale SSH
//! hosts connect through instead of the system's VPN (architecture §5.1, §5.2).

use crate::Millis;

wire_enum! {
    /// * `unavailable`: no node here (desktop, devserver), or its library failed to load
    ///   (`TailnetStatus.error`).
    /// * `signedOut`: not set up; hosts use the device's network.
    /// * `stopped`: signed in; the node is off while TeleFlock is in the background.
    /// * `starting`: the node is coming up.
    /// * `needsLogin`: waiting for the sign-in at `authUrl` (the first one, or again after the
    ///   node key expired: `expired`).
    /// * `needsApproval`: the tailnet needs an admin to approve this device.
    /// * `running`: on the tailnet (`tailnet`, `ips`).
    /// * `error`: the node failed (`error`); the next start tries again.
    pub enum TailnetState { Unavailable, SignedOut, Stopped, Starting, NeedsLogin, NeedsApproval, Running, Error }
}

wire_struct! {
    pub struct TailnetStatus {
        pub state: TailnetState,
        /// This device's name on the tailnet (its MagicDNS name derives from it).
        pub device_name: String,
        /// Sign-in page while `needsLogin` (open it in the browser).
        pub auth_url: Option<String>,
        /// The tailnet's name (`example.com`, `alice@example.com`).
        pub tailnet: Option<String>,
        /// This device's MagicDNS name (`teleflock-pixel.tail1234.ts.net`).
        pub dns_name: Option<String>,
        /// This device's tailnet addresses, IPv4 first.
        #[serde(default)]
        pub ips: Vec<String>,
        /// The user the device belongs to (login name); absent for a tagged device.
        pub user: Option<String>,
        /// ACL tags of a device signed in with a tagged auth key: it acts as these tags, not as
        /// the user, for Tailscale SSH and the tailnet policy.
        #[serde(default)]
        pub tags: Vec<String>,
        /// When the node key expires; absent when key expiry is off for this device.
        pub key_expiry: Option<Millis>,
        /// The node key expired: sign in again.
        #[serde(default)]
        pub expired: bool,
        /// Why the last start or sign-in failed, in plain words.
        pub error: Option<String>,
        /// Control server other than Tailscale's (Headscale); absent: Tailscale.
        pub control_url: Option<String>,
    }
}

/// `tailnet.signIn`. Without `authKey`: the sign-in page (`TailnetStatus.authUrl`), which the app
/// opens in the browser. The auth key is write-only: used for this registration, never stored,
/// returned or logged.
#[serde_with::skip_serializing_none]
#[derive(Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, optional_fields)]
pub struct TailnetSignInParams {
    /// `tskey-auth-…`. A tagged key makes the device act as its tags.
    pub auth_key: Option<String>,
    /// Name on the tailnet (absent: the saved one, else from the device name).
    pub device_name: Option<String>,
    /// Control server URL (Headscale); absent: keep the saved one; empty: Tailscale's.
    pub control_url: Option<String>,
}

/// Redacted: shows whether an auth key is present, never its value.
impl std::fmt::Debug for TailnetSignInParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TailnetSignInParams")
            .field("auth_key", &self.auth_key.as_ref().map(|_| "<redacted>"))
            .field("device_name", &self.device_name)
            .field("control_url", &self.control_url)
            .finish()
    }
}

wire_struct! {
    pub struct TailnetDeviceNameParams {
        pub device_name: String,
    }
}
