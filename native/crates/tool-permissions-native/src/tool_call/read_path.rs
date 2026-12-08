//! Native authorization for registered read-family tools.

use super::{
    DestinationReview, ToolDecision,
    export_review::{PolicyWarning, ReviewTool},
    scope::{PolicyError, Scope, ScopedDecision},
};
use crate::audit::storage::append_permission_record;
use crate::contract::PermissionDecision;
use crate::path_trust::evaluate_in_session;
use crate::rule_save::destination::PolicyScope;
use napi::bindgen_prelude::{Function, JsObjectValue, Object, Unknown};
use napi::{Env, JsValue, Result};
use pi_api::{NodeFileSystem, NodeHost, ProjectConfig};

pub(crate) fn authorize(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    event: &Object,
    context: &Object,
    tui_available: bool,
    tool: ReviewTool,
) -> Result<ToolDecision> {
    let tool_name = tool.name();
    let mut input: Object = event.get_named_property("input")?;
    let cwd: String = context.get_named_property("cwd")?;
    let requested = input
        .get::<String>("path")
        .ok()
        .flatten()
        .unwrap_or_default();
    let fs = node.file_system();
    let target = match evaluate_in_session(env, fs, project, tool_name, &cwd, &requested) {
        Ok(target) => target,
        Err(error) => {
            let reason = format!("Blocked {tool_name}: {error}");
            audit_read(env, node, tool, &cwd, None, "deny_path_resolution", &reason);
            return Ok(ToolDecision::Deny(reason.into()));
        }
    };
    let Ok(Some((arguments, normalized))) = normalized_arguments(env, &input, &target.path) else {
        return Ok(ToolDecision::Delegate);
    };
    let policy = Scope {
        env: &env,
        fs,
        project,
    };
    let headless = matches!(context.get::<bool>("hasUI"), Ok(Some(false)));
    let configured = match policy.decide(&target.cwd, |source| {
        crate::policy::decision_for_scoped_read(env, source, &normalized, arguments)
    }) {
        Ok(configured) => configured,
        Err(PolicyError::Diagnostic(diagnostic)) => {
            let decision =
                diagnostic.into_decision(env, node, event, context, cwd, tui_available)?;
            return adopt_decision(&mut input, &target.path, decision);
        }
        // Undecidable policy remains at the legacy boundary.
        Err(_) => return Ok(ToolDecision::Delegate),
    };
    let (decision, reason) = if matches!(configured, ScopedDecision::Deny)
        || (target.decision == PermissionDecision::Deny && !target.aiignore_match)
    {
        (
            "deny_pattern",
            format!("Blocked {tool_name}: arguments match a configured deny rule."),
        )
    } else if target.decision == PermissionDecision::Deny {
        let ignore = fs.join(&env, target.cwd, ".aiignore")?;
        (
            "deny_aiignore",
            aiignore_denial(tool_name, &requested, &ignore),
        )
    } else if let Some(diagnostic) = target.diagnostic {
        if !headless {
            let decision = PolicyWarning::read_path(cwd, target.path.clone(), diagnostic, tool)
                .into_review(event, context, tui_available)?;
            return adopt_decision(&mut input, &target.path, decision);
        }
        (
            "deny_policy_error",
            format!("Blocked {tool_name}: {diagnostic}"),
        )
    } else {
        let Ok(source) = read_allow_source(&configured, node, env) else {
            return Ok(ToolDecision::Delegate);
        };
        let implicit = source
            .is_some()
            .then_some(true)
            .or_else(|| containment(env, fs, &target));
        match implicit {
            Some(true) => {
                return allow_read(env, node, &mut input, &cwd, &target.path, source, tool);
            }
            None => return Ok(ToolDecision::Delegate),
            Some(false) => {}
        }
        if !headless {
            let Some(review) =
                external_review(event, context, &cwd, &target, &policy, &normalized, tool)?
            else {
                return Ok(ToolDecision::Delegate);
            };
            let decision = review.into_review(context, tui_available)?;
            return adopt_decision(&mut input, &target.path, decision);
        }
        (
            "deny_no_ui",
            format!(
                "Blocked {tool_name}: accessing paths outside the project requires explicit interactive permission or an allow rule."
            ),
        )
    };
    input.set_named_property("path", &target.path)?;
    audit_read(env, node, tool, &cwd, Some(&target.path), decision, &reason);
    Ok(ToolDecision::Deny(reason.into()))
}

fn read_allow_source(
    configured: &ScopedDecision,
    node: &NodeHost,
    env: Env,
) -> Result<Option<&'static str>> {
    match configured {
        ScopedDecision::Allow(PolicyScope::Project) => Ok(Some("project")),
        ScopedDecision::Allow(PolicyScope::User) => Ok(Some("user")),
        _ => crate::lifecycle_callbacks::yolo_mode_enabled(node, env)
            .map(|enabled| enabled.then_some("yolo_mode")),
    }
}

fn external_review(
    event: &Object,
    context: &Object,
    cwd: &str,
    target: &crate::contract::PathTrustResponse,
    policy: &Scope,
    input: &serde_json::Value,
    tool: ReviewTool,
) -> Result<Option<DestinationReview>> {
    if context.get::<bool>("hasUI")? != Some(true) {
        return Ok(None);
    }
    let user_policy = policy.user_policy_path()?;
    DestinationReview::prepare_read(event, cwd, target, &user_policy, input, tool)
}

fn containment(
    env: Env,
    fs: &NodeFileSystem,
    target: &crate::contract::PathTrustResponse,
) -> Option<bool> {
    if target.decision == PermissionDecision::Allow {
        return Some(true);
    }
    if target.cwd == "/" {
        return Some(
            target
                .path
                .strip_prefix('/')
                .is_some_and(relative_is_inside),
        );
    }
    if target.cwd.starts_with('/') {
        return Some(false);
    }
    // Leave UNC paths and trusted project policy lookup to the legacy boundary.
    if target.trust_eligible || !drive_absolute(&target.cwd) || !drive_absolute(&target.path) {
        return None;
    }
    fs.relative(&env, &target.cwd, &target.path)
        .ok()
        .map(|relative| relative_is_inside(&relative))
}

fn drive_absolute(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

fn relative_is_inside(relative: &str) -> bool {
    !relative.starts_with("..")
        && !relative.starts_with('/')
        && !matches!(relative.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic())
}

fn aiignore_denial(tool: &str, requested: &str, ignore: &str) -> String {
    let display = if requested.is_empty() { "." } else { requested };
    format!("Blocked {tool}: {display} is matched by {ignore}.")
}

fn adopt_decision(input: &mut Object, path: &str, decision: ToolDecision) -> Result<ToolDecision> {
    if !matches!(decision, ToolDecision::Delegate) {
        input.set_named_property("path", path)?;
    }
    Ok(decision)
}

fn allow_read(
    env: Env,
    node: &NodeHost,
    input: &mut Object,
    cwd: &str,
    path: &str,
    source: Option<&str>,
    tool: ReviewTool,
) -> Result<ToolDecision> {
    input.set_named_property("path", path)?;
    if let Some(source) = source {
        audit_read(env, node, tool, cwd, Some(path), "allow_pattern", source);
    }
    Ok(ToolDecision::Allow)
}

fn audit_read(
    env: Env,
    node: &NodeHost,
    tool: ReviewTool,
    cwd: &str,
    path: Option<&str>,
    decision: &str,
    reason: &str,
) {
    let mut record = serde_json::json!({
        "tool": tool.name(), "decision": decision, "cwd": cwd, "reason": reason,
    });
    if let Some(path) = path {
        record["path"] = path.into();
    }
    append_permission_record(env, node, record);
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
