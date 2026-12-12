//! Authorization for tool calls that operate on a filesystem path.

pub(crate) mod edit;
mod preview;
pub(crate) mod read;
pub(crate) mod write;

use super::{ToolDecision, review::ReviewTool};
use crate::audit::storage::append_permission_record;
use napi::bindgen_prelude::{Function, JsObjectValue, Object, Unknown};
use napi::{Env, JsValue, Result};
use pi_api::NodeHost;

fn adopt_decision(input: &mut Object, path: &str, decision: ToolDecision) -> Result<ToolDecision> {
    if !matches!(decision, ToolDecision::Delegate) {
        input.set_named_property("path", path)?;
    }
    Ok(decision)
}

struct PathAudit<'a> {
    env: Env,
    node: &'a NodeHost,
    tool: ReviewTool,
    cwd: &'a str,
}

impl<'a> PathAudit<'a> {
    fn new(env: Env, node: &'a NodeHost, tool: ReviewTool, cwd: &'a str) -> Self {
        Self {
            env,
            node,
            tool,
            cwd,
        }
    }

    fn record(&self, path: Option<&str>, decision: &str, reason: Option<&str>) {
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
    let json: Object = global.get_named_property("JSON")?;
    let stringify: Function<Unknown, Option<String>> = json.get_named_property("stringify")?;
    Ok(stringify
        .call(normalized.to_unknown())?
        .and_then(|input| serde_json::from_str(&input).ok())
        .map(|input| (normalized, input)))
}
