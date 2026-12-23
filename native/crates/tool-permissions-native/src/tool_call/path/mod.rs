//! Authorization for tool calls that operate on a filesystem path.

pub(crate) mod edit;
mod preview;
pub(crate) mod read;
pub(crate) mod write;

use super::{ToolDecision, custom::WORKER_FAILURE, review::ReviewTool};
use crate::{audit::storage::append_permission_record, regress_worker::WorkerFailure};
use napi::bindgen_prelude::{Function, JsObjectValue, Object, Unknown};
use napi::{Env, JsValue, Result};
use pi_api::NodeHost;

fn adopt_decision(input: &mut Object, path: &str, decision: ToolDecision) -> Result<ToolDecision> {
    if !matches!(decision, ToolDecision::Delegate) {
        input.set_named_property("path", path)?;
    }
    Ok(decision)
}

pub(super) struct PathAudit<'a> {
    env: Env,
    node: &'a NodeHost,
    tool: ReviewTool,
    cwd: &'a str,
}

impl<'a> PathAudit<'a> {
    pub(super) fn new(env: Env, node: &'a NodeHost, tool: ReviewTool, cwd: &'a str) -> Self {
        Self {
            env,
            node,
            tool,
            cwd,
        }
    }

    pub(super) fn deny_worker(&self, path: &str, cause: WorkerFailure) -> ToolDecision {
        self.record(Some(path), "deny_policy_worker", Some(cause.audit_reason()));
        let reason = match cause {
            WorkerFailure::Cancelled => "Permission policy evaluation was cancelled.",
            _ => WORKER_FAILURE,
        };
        ToolDecision::Deny(reason.into())
    }

    pub(super) fn record(&self, path: Option<&str>, decision: &str, reason: Option<&str>) {
        let mut record =
            serde_json::json!({ "tool": self.tool.name(), "cwd": self.cwd, "decision": decision });
        if let Some(path) = path {
            record["path"] = path.into();
        }
        if let Some(reason) = reason {
            record["reason"] = reason.into();
        }
        append_permission_record(self.env, self.node, record);
    }
}

fn normalized_arguments<'env>(
    env: Env,
    input: &Object<'env>,
    path: &str,
) -> Result<Option<(Object<'env>, serde_json::Value)>> {
    let global = env.get_global()?;
    let object = global
        .get_named_property::<Unknown>("Object")?
        .coerce_to_object()?;
    let keys: Function<Unknown, Vec<String>> = object.get_named_property("keys")?;
    let mut normalized = Object::new(&env)?;
    for key in keys.call(input.to_unknown())? {
        if key == "path" {
            normalized.set_named_property("path", path)?;
            continue;
        }
        // Assignment does not reproduce spread for __proto__. A custom toJSON
        // might also depend on the exact shape and property order of the copy.
        if matches!(key.as_str(), "__proto__" | "toJSON") {
            return Ok(None);
        }
        normalized.set_named_property(&key, input.get_named_property::<Unknown>(&key)?)?;
    }
    normalized.set_named_property("path", path)?;
    Ok(super::argument_snapshot(env, &normalized)?.map(|input| (normalized, input)))
}
