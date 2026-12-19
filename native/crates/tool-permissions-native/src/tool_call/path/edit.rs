//! Preflight for registered edits, before configured argument policy or YOLO.

use super::{
    PathAudit,
    write::{Destination, resolve_destination},
};
use crate::tool_call::review::ReviewTool;
use napi::bindgen_prelude::{JsObjectValue, Object, PromiseRaw};
use napi::{Env, Result};
use pi_api::{EditDryRun, EditEngine, EditPair, NodeHost, ProjectConfig};

pub(crate) enum Preflight {
    Delegate,
    Deny(String),
    Pending(Destination, PromiseRaw<'static, EditDryRun>),
}

pub(crate) fn start(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    engine: &EditEngine,
    event: &Object,
    context: &Object,
) -> Result<Preflight> {
    let input: Object = event.get_named_property("input")?;
    let Ok(Some(edits)) = input.get::<Vec<EditPair>>("edits") else {
        return Ok(Preflight::Delegate);
    };
    let cwd = context.get_named_property("cwd")?;
    let destination = match resolve_destination(env, node, project, &input, cwd, ReviewTool::Edit) {
        Ok(destination) => destination,
        Err(denial) => return Ok(Preflight::Deny(denial.0)),
    };
    match engine.dry_run(&env, &destination.target.path, edits) {
        Ok(pending) => Ok(Preflight::Pending(destination, pending)),
        Err(error) if error.status != napi::Status::PendingException => {
            audit_denial(env, node, &destination, event, UNAVAILABLE)?;
            Ok(Preflight::Deny(UNAVAILABLE.into()))
        }
        Err(error) => Err(error),
    }
}

pub(crate) const UNAVAILABLE: &str = "Could not validate edit before permission review.";

pub(crate) fn audit_denial(
    env: Env,
    node: &NodeHost,
    destination: &Destination,
    event: &Object,
    reason: &str,
) -> Result<()> {
    let path = &destination.target.path;
    let mut input: Object = event.get_named_property("input")?;
    input.set_named_property("path", path)?;
    PathAudit::new(env, node, ReviewTool::Edit, &destination.cwd).record(
        Some(path),
        "deny_preflight",
        Some(reason),
    );
    Ok(())
}
