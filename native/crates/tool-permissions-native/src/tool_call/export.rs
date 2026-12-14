//! Native authorization for the write performed by a subagent context export.

use super::{
    ToolDecision,
    review::DestinationReview,
    scope::{PolicyError, Scope, ScopedDecision},
};
use crate::audit::storage::append_permission_record;
use napi::Env;
use napi::bindgen_prelude::{JsObjectValue, Object};
use pi_api::{NodeHost, ProjectConfig};

const CONFIGURED_DENY: &str = "Blocked write: arguments match a configured deny rule.";
const HEADLESS_DENY: &str =
    "Blocked write: file edits require explicit interactive permission or an allow rule.";

pub(crate) fn authorize(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    event: &Object,
    context: &Object,
    tui_available: bool,
) -> napi::Result<ToolDecision> {
    let mut input: Object = event.get_named_property("input")?;
    let cwd: String = context.get_named_property("cwd")?;
    let raw: String = input.get_named_property("full_context")?;
    let requested = raw.strip_prefix('@').unwrap_or(&raw);
    let fs = node.file_system();
    let target =
        match crate::path_trust::evaluate_in_session(env, fs, project, "write", &cwd, requested) {
            Ok(target) => target,
            Err(error) => {
                let reason = format!("Blocked write: {error}");
                audit_export(env, node, &cwd, None, "deny_path_resolution", Some(&reason));
                return Ok(ToolDecision::Deny(reason.into()));
            }
        };
    // The legacy export uses only the resolved path, not the path-trust verdict.
    let policy = Scope {
        env: &env,
        fs,
        project,
    };
    let configured = policy.decide(&target.cwd, |source| {
        crate::policy::decision_for_scoped_write(env, source, &target.path)
    });
    let (decision, label, reason) = match configured {
        Ok(ScopedDecision::Allow(_)) => (ToolDecision::Allow, "allow_pattern", None),
        Ok(ScopedDecision::Deny(_)) => (
            ToolDecision::Deny(CONFIGURED_DENY.into()),
            "deny_pattern",
            Some(CONFIGURED_DENY),
        ),
        Ok(ScopedDecision::Ask) => match crate::lifecycle_callbacks::yolo_mode_enabled(node, env) {
            Ok(true) => (ToolDecision::Allow, "allow_pattern", None),
            Ok(false) if matches!(context.get_named_property::<bool>("hasUI"), Ok(false)) => (
                ToolDecision::Deny(HEADLESS_DENY.into()),
                "deny_no_ui",
                Some(HEADLESS_DENY),
            ),
            Ok(false) => {
                let review = interactive_review(
                    event,
                    context,
                    &input,
                    &cwd,
                    &target.path,
                    requested,
                    tui_available,
                )?;
                if !matches!(review, ToolDecision::Delegate) {
                    input.set_named_property("full_context", &target.path)?;
                }
                return Ok(review);
            }
            Err(_) => return Ok(ToolDecision::Delegate),
        },
        Err(PolicyError::Diagnostic(failure)) => {
            let decision = failure.into_decision(env, node, event, context, cwd, tui_available)?;
            if !matches!(decision, ToolDecision::Delegate) {
                input.set_named_property("full_context", &target.path)?;
            }
            return Ok(decision);
        }
        Err(_) => return Ok(ToolDecision::Delegate),
    };
    input.set_named_property("full_context", &target.path)?;
    audit_export(env, node, &cwd, Some(&target.path), label, reason);
    Ok(decision)
}

fn interactive_review(
    event: &Object,
    context: &Object,
    input: &Object,
    cwd: &str,
    path: &str,
    requested: &str,
    tui_available: bool,
) -> napi::Result<ToolDecision> {
    if context.get::<bool>("hasUI")? != Some(true) {
        return Ok(ToolDecision::Delegate);
    }
    let Some(review) = DestinationReview::prepare_export(event, input, cwd, path, requested)?
    else {
        return Ok(ToolDecision::Delegate);
    };
    review.into_review(context, tui_available)
}

fn audit_export(
    env: Env,
    node: &NodeHost,
    cwd: &str,
    path: Option<&str>,
    decision: &str,
    reason: Option<&str>,
) {
    let mut line = serde_json::json!({
        "tool": "write",
        "decision": decision,
        "cwd": cwd,
    });
    if let Some(path) = path {
        line["path"] = path.into();
    }
    if let Some(reason) = reason {
        line["reason"] = reason.into();
    }
    append_permission_record(env, node, line);
}
