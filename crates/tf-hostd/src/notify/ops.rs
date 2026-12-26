//! `notify.*` (architecture §3.21): the host's routing policy, the apps connected to the caller's
//! herdr session, push channels (write-only secrets) and tests.

use serde_json::Value;

use tf_proto::{ApiError, HostMethod};

use crate::clients::ClientHandle;
use crate::ops::{to_value, Ctx};

pub async fn handle(ctx: &Ctx, req: HostMethod, client: &ClientHandle) -> Result<Value, ApiError> {
    let (n, session) = (ctx.notify.clone(), ctx.herdr_session.as_str());
    match req {
        HostMethod::NotifyConfigGet(_) => {}
        HostMethod::NotifySetPolicy(p) => saved(move || n.set_policy(p)).await?,
        HostMethod::NotifySaveChannel(s) => saved(move || n.save_channel(s).map(drop)).await?,
        HostMethod::NotifyRemoveChannel(r) => saved(move || n.remove_channel(&r.id)).await?,
        HostMethod::NotifyTest(p) => return to_value(n.test(&ctx.state, session, p).await?),
        other => return Err(ApiError::new("unknown_method", format!("unknown method `{}`", other.name()))),
    }
    to_value(ctx.notify.config(session, client.id()))
}

/// Changes the settings where they may wait for the disk.
async fn saved(change: impl FnOnce() -> Result<(), ApiError> + Send + 'static) -> Result<(), ApiError> {
    tokio::task::spawn_blocking(change).await.map_err(|e| ApiError::new("internal", e.to_string()))?
}
