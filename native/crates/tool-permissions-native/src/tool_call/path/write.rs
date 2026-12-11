//! Native path and policy decisions for registered writes.

use super::{PathAudit, adopt_decision, normalized_arguments, preview::prepare_write_preview};
use crate::contract::{PathTrustResponse, PermissionDecision};
use crate::path_trust::evaluate_in_session;
use crate::policy::{PathArgumentPolicy, decision_for_path_arguments};
use crate::tool_call::{
    ToolDecision,
    review::{DestinationReview, PolicyWarning, ReviewTool},
    scope::{PolicyError, Scope, ScopedDecision},
};
use napi::bindgen_prelude::{JsObjectValue, Object};
use napi::{Env, Result};
use pi_api::{NodeHost, ProjectConfig, TextDiff};

pub(crate) fn authorize(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    event: &Object,
    context: &Object,
    tui_available: bool,
    formatter: Option<&TextDiff>,
) -> Result<ToolDecision> {
    let mut input: Object = event.get_named_property("input")?;
    let cwd: String = context.get_named_property("cwd")?;
    let audit = PathAudit::new(env, node, ReviewTool::Write, &cwd);
    let requested = input
        .get::<String>("path")
        .ok()
        .flatten()
        .unwrap_or_default();
    let fs = node.file_system();
    let target = match evaluate_in_session(env, fs, project, "write", &cwd, &requested) {
        Ok(target) => target,
        Err(error) => {
            let reason = format!("Blocked write: {error}");
            audit.record(None, "deny_path_resolution", Some(&reason));
            return Ok(ToolDecision::Deny(reason.into()));
        }
    };
    let Ok(Some((arguments, normalized))) = normalized_arguments(env, &input, &target.path) else {
        return Ok(ToolDecision::Delegate);
    };
    let scope = Scope {
        env: &env,
        fs,
        project,
    };
    let configured = match scope.decide(&target.cwd, |source| {
        decision_for_path_arguments(
            env,
            source,
            &normalized,
            arguments,
            PathArgumentPolicy::Write,
        )
    }) {
        Ok(configured) => configured,
        Err(PolicyError::Diagnostic(diagnostic)) => {
            let decision =
                diagnostic.into_decision(env, node, event, context, cwd, tui_available)?;
            return adopt_decision(&mut input, &target.path, decision);
        }
        Err(_) => return Ok(ToolDecision::Delegate),
    };
    let headless = matches!(context.get::<bool>("hasUI"), Ok(Some(false)));
    if let Some(diagnostic) = target.diagnostic.as_ref().filter(|_| {
        !headless
            && !matches!(configured, ScopedDecision::Deny)
            && target.decision != PermissionDecision::Deny
    }) {
        let decision = PolicyWarning::for_path(
            cwd,
            target.path.clone(),
            diagnostic.clone(),
            ReviewTool::Write,
        )
        .into_review(event, context, tui_available)?;
        return adopt_decision(&mut input, &target.path, decision);
    }
    let outcome = match terminal_outcome(env, node, &target, &configured, &requested, headless)? {
        WriteOutcome::Settled(outcome) => outcome,
        WriteOutcome::Review if context.get::<bool>("hasUI")? == Some(true) => {
            let Ok(Some(preview)) =
                prepare_write_preview(env, fs, formatter, &target.path, &normalized)
            else {
                return Ok(ToolDecision::Delegate);
            };
            let Some(review) = DestinationReview::prepare_write(
                event,
                &cwd,
                &target.path,
                &requested,
                &normalized,
                preview,
            )?
            else {
                return Ok(ToolDecision::Delegate);
            };
            let decision = review.into_review(context, tui_available)?;
            return adopt_decision(&mut input, &target.path, decision);
        }
        WriteOutcome::Review | WriteOutcome::Delegate => return Ok(ToolDecision::Delegate),
    };
    input.set_named_property("path", &target.path)?;
    audit.record(Some(&target.path), outcome.label, outcome.denial.as_deref());
    Ok(outcome.denial.map_or(ToolDecision::Allow, |reason| {
        ToolDecision::Deny(reason.into())
    }))
}

enum WriteOutcome {
    Settled(TerminalOutcome),
    Review,
    Delegate,
}

struct TerminalOutcome {
    label: &'static str,
    denial: Option<String>,
}

impl TerminalOutcome {
    fn denied(label: &'static str, reason: impl Into<String>) -> Self {
        Self {
            label,
            denial: Some(reason.into()),
        }
    }
}

fn terminal_outcome(
    env: Env,
    node: &NodeHost,
    target: &PathTrustResponse,
    configured: &ScopedDecision,
    requested: &str,
    headless: bool,
) -> Result<WriteOutcome> {
    if matches!(configured, ScopedDecision::Deny)
        || (target.decision == PermissionDecision::Deny && !target.aiignore_match)
    {
        return Ok(WriteOutcome::Settled(TerminalOutcome::denied(
            "deny_pattern",
            "Blocked write: arguments match a configured deny rule.",
        )));
    }
    if target.decision == PermissionDecision::Deny {
        let ignore = node
            .file_system()
            .join(&env, target.cwd.clone(), ".aiignore")?;
        let display = if requested.is_empty() { "." } else { requested };
        return Ok(WriteOutcome::Settled(TerminalOutcome::denied(
            "deny_aiignore",
            format!("Blocked write: {display} is matched by {ignore}."),
        )));
    }
    if let Some(diagnostic) = &target.diagnostic {
        return Ok(WriteOutcome::Settled(TerminalOutcome::denied(
            "deny_policy_error",
            format!("Blocked write: {diagnostic}"),
        )));
    }
    if matches!(configured, ScopedDecision::Allow(_))
        || target.decision == PermissionDecision::Allow
    {
        return Ok(WriteOutcome::Settled(TerminalOutcome {
            label: "allow_pattern",
            denial: None,
        }));
    }
    match crate::lifecycle_callbacks::yolo_mode_enabled(node, env) {
        Ok(true) => Ok(WriteOutcome::Settled(TerminalOutcome {
            label: "allow_pattern",
            denial: None,
        })),
        Ok(false) if headless => Ok(WriteOutcome::Settled(TerminalOutcome::denied(
            "deny_no_ui",
            "Blocked write: file edits require explicit interactive permission or an allow rule.",
        ))),
        Ok(false) => Ok(WriteOutcome::Review),
        Err(_) => Ok(WriteOutcome::Delegate),
    }
}
