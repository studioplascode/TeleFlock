//! Git hosting (architecture §3.41): which forge a repository is on, GitHub through the GitHub CLI
//! (`gh`) or GitLab through the GitLab CLI (`glab`), and glab's sign-in on a host
//! (`glab.authStatus`, `glab.authStart`).
//!
//! GitHub is the primary target: every GitHub feature works as before, and fields that name a
//! forge are absent for GitHub (and from hosts that predate GitLab support), so older apps and
//! hosts read each other unchanged. GitLab works where GitLab and glab can do the same thing, in a
//! reduced way where they differ; the README's feature list has the table.

use crate::{AuthFlow, GhAccount};

wire_enum! {
    /// Where a repository is hosted, by its git remote: `github.com` and GitHub Enterprise hosts
    /// (`gh`), `gitlab.com` and self-managed GitLab (`glab`). An absent forge field means GitHub
    /// (or a host that predates GitLab support).
    pub enum Forge { Github, Gitlab }
}

wire_struct! {
    /// One forge CLI on a host as Host setup and Pull requests see it.
    pub struct ForgeCli {
        pub forge: Forge,
        /// `gh` | `glab`.
        pub cli: String,
        pub installed: bool,
        /// Some account works (`gh auth status`, `glab auth status`). Absent: not known yet.
        pub signed_in: Option<bool>,
        /// The hosts it knows (its config and sign-ins), the hosted forge's first (`github.com`;
        /// `gitlab.com`, `gitlab.example.com`). Empty when it is not installed.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub hosts: Vec<String>,
    }
}

wire_struct! {
    /// `glab.authStatus`: the GitLab CLI's sign-in on the host, in `gh.authStatus`'s shape.
    pub struct GlabAuthStatus {
        /// glab is installed (otherwise Host setup offers `install-glab`).
        pub installed: bool,
        pub version: Option<String>,
        /// One per host glab knows (`glab auth status`): `login` is the GitLab username, `ok` the
        /// token works, `tokenSource` where glab keeps it (its config file, `GITLAB_TOKEN`, the
        /// keyring), `gitProtocol` `https` or `ssh`. `active` is true for each (glab has one
        /// account per host). Working accounts first, gitlab.com's first among them.
        #[serde(default)]
        pub accounts: Vec<GhAccount>,
        /// git uses glab's sign-in for HTTPS to the GitLab hosts (`glab auth git-credential` as
        /// git's `credential.<url>.helper`).
        #[serde(default)]
        pub git_credential_helper: bool,
        /// Sign-ins running on the host (`glab.authStart`), newest first.
        #[serde(default)]
        pub flows: Vec<AuthFlow>,
    }
}

wire_struct! {
    pub struct GlabAuthStartParams {
        /// Default `gitlab.com`; a self-managed GitLab host (`gitlab.example.com[:port]`).
        pub hostname: Option<String>,
        /// Afterwards let git push and pull over HTTPS with this sign-in (glab as git's credential
        /// helper for the host). Default true.
        pub setup_git: Option<bool>,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forge_names_on_the_wire() {
        assert_eq!(serde_json::to_string(&Forge::Github).unwrap(), "\"github\"");
        assert_eq!(serde_json::to_string(&Forge::Gitlab).unwrap(), "\"gitlab\"");
        let cli: ForgeCli = serde_json::from_str(r#"{"forge":"gitlab","cli":"glab","installed":true}"#).unwrap();
        assert_eq!((cli.forge, cli.signed_in, cli.hosts.len()), (Forge::Gitlab, None, 0));
    }
}
