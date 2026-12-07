//! omp's agent mesh (omp ≥ 19.3) as tf-hostd sees it (hosts ≥ 0.9.8, architecture §3.34): the
//! top-level omp instances on one host message each other's agents through omp's daemon
//! (`write agent://<pid>` reaches that instance's main agent, `agent://<pid>/<id>` one of its
//! subagents). Agent chat logs name such an agent by omp's address; [`MeshPeer`] says who it is.
//! `host.agentMesh` ([`AgentMeshView`]) holds every conversation between instances once.

use crate::session::IrcReceipt;
use crate::Millis;

wire_enum! {
    /// Whether an omp instance takes part in omp's agent mesh.
    pub enum MeshState {
        /// In the mesh: it can message the other instances and they it.
        Joined,
        /// omp's `task.crossInstance` setting is off.
        Off,
        /// The setting is on but the instance is not in the mesh: its omp daemon has no `agents`
        /// room (a daemon an older omp started), no daemon runs, or omp is still joining.
        Unavailable,
        /// omp before 19.3: no agent mesh.
        Unsupported,
        /// Not known: the instance's TeleFlock bridge is older than 2.9.0, or it has none.
        Unknown,
    }
}

wire_struct! {
    /// An agent of another omp instance on this host, as a log names it: omp's mesh address,
    /// `<pid>` (that instance's main agent) or `<pid>/<id>` (one of its subagents), and what
    /// tf-hostd knows of it.
    pub struct MeshPeer {
        pub address: String,
        pub pid: u32,
        /// The subagent the address names (`<pid>/<id>`); absent: the main agent.
        pub subagent: Option<String>,
        /// The TeleFlock agent (this host's board) that runs the instance.
        pub agent_id: Option<String>,
        /// The instance's omp session.
        pub session_id: Option<String>,
        /// The instance's session title: what omp shows in place of the pid.
        pub title: Option<String>,
        pub cwd: Option<String>,
    }
}

wire_struct! {
    /// What `host.agentMesh` holds now (`HostInfo.agentMesh`): fetch again when `rev` or `epoch`
    /// changes.
    pub struct AgentMeshInfo {
        pub epoch: String,
        pub rev: u64,
        /// Messages between instances.
        pub count: u32,
        /// TeleFlock agents in the mesh now.
        pub joined: u32,
    }
}

wire_struct! {
    /// One omp instance of the host: a TeleFlock agent's omp, or one TeleFlock does not run (from
    /// omp's mesh roster).
    pub struct MeshInstance {
        /// Its key in the view: its omp session id, else `pid:<pid>`.
        pub key: String,
        /// Its omp process now; absent once it ended.
        pub pid: Option<u32>,
        /// The TeleFlock agent that runs it.
        pub agent_id: Option<String>,
        pub session_id: Option<String>,
        /// Its session title (omp's name of the instance).
        pub title: Option<String>,
        pub cwd: Option<String>,
        /// Its main agent's status in omp's roster (`running`, `idle`, `parked`, …).
        pub status: Option<String>,
        /// When its main agent last did something, as its roster says.
        pub last_activity: Option<Millis>,
        pub mesh: MeshState,
        /// Why it is not in the mesh, in words (omp's own when omp says).
        pub mesh_note: Option<String>,
    }
}

wire_struct! {
    /// One end of a message between instances.
    pub struct MeshEnd {
        /// [`MeshInstance::key`].
        pub instance: String,
        /// The agent in that instance: `Main`, or a subagent id.
        pub agent: String,
    }
}

wire_struct! {
    /// One message between agents of two omp instances, once however many sides saw it (the
    /// sender's bridge and transcript, the recipient's).
    pub struct MeshMessage {
        /// Stable while the logs it comes from are (an epoch of the view).
        pub id: String,
        pub from: MeshEnd,
        pub to: MeshEnd,
        /// Markdown body.
        pub text: String,
        pub at: Millis,
        /// `id` of the message this one answers, when it is in the view.
        pub reply_to: Option<String>,
        /// A progress note: the sender promises the reply later.
        pub progress: bool,
        pub wake_relay: bool,
        /// The recipient's: `pending`, `injected` (queued until it ends its current step),
        /// `woken`, `revived`, `received` (its transcript has it), `failed` (`error`: no such
        /// instance, omp's 20 messages per 10 minutes from one instance spent, …).
        pub receipt: IrcReceipt,
        /// The view's revision of its last change.
        pub rev: u64,
    }
}

wire_struct! {
    /// `host.agentMesh`: the host's omp instances and every message between them, oldest first.
    pub struct AgentMeshView {
        pub epoch: String,
        pub rev: u64,
        pub instances: Vec<MeshInstance>,
        pub messages: Vec<MeshMessage>,
        /// Older messages were left out (the view keeps the newest).
        pub truncated: bool,
    }
}
