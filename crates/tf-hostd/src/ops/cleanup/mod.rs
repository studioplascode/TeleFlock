//! `cleanup.*` (architecture §3.17): the Cleanup page. Linked worktrees with what deciding whether
//! to delete them takes (`scan`), kept fresh by the host in the background (`schedule`) and worked
//! out again only where something changed (`signals`, `tree`), their removal checked on the
//! worktree itself right before (`remove`), a group's "Delete all" whatever their state as the user
//! confirmed it (`discard`), a worktree's rebuildable folders (`target`, `node_modules`, …) freed
//! while the worktree stays (`rebuild`, `prune`, each folder set aside before it goes: `aside`),
//! omp's storage maintenance limited to what is not a session (`storage`), and shells nobody uses
//! (`shells`: listed, and closed by themselves unless switched off). Sessions are never archived or
//! deleted here.

pub mod discard;
pub mod prune;
pub mod remove;
pub mod scan;
pub mod schedule;
pub mod shells;
pub mod storage;

mod aside;
mod cache;
mod delete;
mod inuse;
mod prs;
pub(crate) mod rebuild;
mod sessions;
mod signals;
mod size;
mod tree;

use serde_json::Value;
use tf_proto::{ApiError, HostMethod};

use crate::clients::ClientHandle;
use crate::ops::worktree::REMOVE_CHECKOUT;
use crate::ops::{Ctx, to_value};

pub async fn handle(ctx: &Ctx, req: HostMethod, client: &ClientHandle) -> Result<Value, ApiError> {
    match req {
        HostMethod::CleanupWorktrees(p) => to_value(scan::report(ctx, &p).await),
        HostMethod::CleanupRemove(p) => {
            to_value(remove::remove(ctx, &p, client, REMOVE_CHECKOUT).await?)
        }
        HostMethod::CleanupPlanReq(p) => to_value(discard::plan(ctx, &p).await?),
        HostMethod::CleanupPrunePlanReq(p) => to_value(prune::plan(ctx, &p).await?),
        HostMethod::CleanupPruneReq(p) => to_value(prune::start(ctx, &p).await?),
        HostMethod::CleanupPruneStatusReq(p) => to_value(prune::status(ctx, p.wait_ms).await),
        HostMethod::CleanupPruneCancel(p) => to_value(prune::cancel(ctx, p.wait_ms).await),
        HostMethod::CleanupPruneLeftovers(p) => to_value(prune::leftovers(ctx, &p).await?),
        HostMethod::CleanupStorageReq(p) => to_value(storage::status(p.wait_ms).await),
        HostMethod::CleanupStorageRun(p) => to_value(storage::run(&p).await?),
        HostMethod::CleanupIdleShellsSet(p) => to_value(shells::set(ctx, &p)?),
        HostMethod::CleanupIdleShellsClose(p) => to_value(shells::close_asked(ctx, &p).await?),
        other => Err(ApiError::new(
            "unknown_method",
            format!("{} is not a cleanup method", other.name()),
        )),
    }
}
