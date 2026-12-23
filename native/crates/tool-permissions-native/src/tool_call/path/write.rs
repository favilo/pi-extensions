//! Native path and policy decisions for registered writes and edits.

mod worker;

pub(crate) use worker::{
    MutationWorkerStart, PreflightedEdit, WorkerMutation, WorkerMutationTarget,
};

use super::{
    PathAudit, adopt_decision, normalized_arguments,
    preview::{prepare_edit_preview, prepare_write_preview},
};
use crate::contract::{PathTrustResponse, PermissionDecision};
use crate::path_trust::evaluate_in_session;
use crate::policy::{ArgumentPolicy, decision_for_arguments};
use crate::tool_call::{
    ToolDecision,
    review::{DestinationReview, PolicyWarning, ReviewTool},
    scope::{PolicyDiagnostic, PolicyError, Scope, ScopedDecision},
};
use napi::bindgen_prelude::{JsObjectValue, Object};
use napi::{Env, Result};
use pi_api::{EditContents, NodeHost, ProjectConfig, TextDiff};

pub(crate) struct Destination {
    pub(super) target: PathTrustResponse,
    pub(super) requested: String,
    pub(super) cwd: String,
}

pub(crate) enum Mutation<'a> {
    Write,
    Edit(&'a Destination, EditContents),
}

impl Mutation<'_> {
    fn tool(&self) -> ReviewTool {
        match self {
            Self::Write => ReviewTool::Write,
            Self::Edit(..) => ReviewTool::Edit,
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(super) struct PathResolutionDenial(pub(super) String);

pub(super) fn resolve_destination(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    input: &Object,
    cwd: String,
    tool: ReviewTool,
) -> std::result::Result<Destination, PathResolutionDenial> {
    let name = tool.name();
    let requested = input
        .get::<String>("path")
        .ok()
        .flatten()
        .unwrap_or_default();
    match evaluate_in_session(env, node.file_system(), project, name, &cwd, &requested) {
        Ok(target) => Ok(Destination {
            target,
            requested,
            cwd,
        }),
        Err(error) => {
            let reason = format!("Blocked {name}: {error}");
            PathAudit::new(env, node, tool, &cwd).record(
                None,
                "deny_path_resolution",
                Some(&reason),
            );
            Err(PathResolutionDenial(reason))
        }
    }
}

pub(crate) fn authorize(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    event: &Object,
    context: &Object,
    tui_available: bool,
    presentation: (Mutation<'_>, Option<&TextDiff>),
) -> Result<ToolDecision> {
    let (mutation, formatter) = presentation;
    let tool = mutation.tool();
    let input: Object = event.get_named_property("input")?;
    let resolved;
    let (destination, edit) = match mutation {
        Mutation::Write => {
            let cwd = context.get_named_property("cwd")?;
            resolved = match resolve_destination(env, node, project, &input, cwd, tool) {
                Ok(destination) => destination,
                Err(denial) => return Ok(ToolDecision::Deny(denial.0.into())),
            };
            (&resolved, None)
        }
        Mutation::Edit(destination, contents) => (destination, Some(contents)),
    };
    let Ok(Some((arguments, normalized))) =
        normalized_arguments(env, &input, &destination.target.path)
    else {
        return Ok(ToolDecision::Delegate);
    };
    let scope = Scope {
        env: &env,
        fs: node.file_system(),
        project,
    };
    let configured = match scope.decide(&destination.target.cwd, |source| {
        decision_for_arguments(env, source, &normalized, &arguments, ArgumentPolicy::Write)
    }) {
        Ok(configured) => Ok(configured),
        Err(PolicyError::Diagnostic(diagnostic)) => Err(diagnostic),
        Err(_) => return Ok(ToolDecision::Delegate),
    };
    settle_mutation(
        MutationPresentation {
            env,
            node,
            event,
            context,
            tui_available,
            formatter,
        },
        PreparedMutation {
            destination,
            tool,
            edit,
            normalized,
        },
        input,
        configured,
    )
}

#[derive(Clone, Copy)]
pub(crate) struct MutationPresentation<'a, 'js> {
    pub(crate) env: Env,
    pub(crate) node: &'a NodeHost,
    pub(crate) event: &'a Object<'js>,
    pub(crate) context: &'a Object<'js>,
    pub(crate) tui_available: bool,
    pub(crate) formatter: Option<&'a TextDiff>,
}

struct PreparedMutation<'a> {
    destination: &'a Destination,
    tool: ReviewTool,
    edit: Option<EditContents>,
    normalized: serde_json::Value,
}

fn settle_mutation(
    presentation: MutationPresentation<'_, '_>,
    mutation: PreparedMutation<'_>,
    mut input: Object,
    configured: std::result::Result<ScopedDecision, PolicyDiagnostic>,
) -> Result<ToolDecision> {
    let MutationPresentation {
        env,
        node,
        event,
        context,
        tui_available,
        formatter,
    } = presentation;
    let PreparedMutation {
        destination:
            Destination {
                target,
                requested,
                cwd,
            },
        tool,
        edit,
        normalized,
    } = mutation;
    let audit = PathAudit::new(env, node, tool, cwd);
    let fs = node.file_system();
    let configured = match configured {
        Ok(configured) => configured,
        Err(diagnostic) => {
            let decision =
                diagnostic.into_decision(env, node, event, context, cwd.clone(), tui_available)?;
            return adopt_decision(&mut input, &target.path, decision);
        }
    };
    let headless = matches!(context.get::<bool>("hasUI"), Ok(Some(false)));
    if let Some(diagnostic) = target.diagnostic.as_ref().filter(|_| {
        !headless
            && !matches!(configured, ScopedDecision::Deny(_))
            && target.decision != PermissionDecision::Deny
    }) {
        let decision =
            PolicyWarning::for_path(cwd.clone(), target.path.clone(), diagnostic.clone(), tool)
                .into_review(event, context, tui_available)?;
        return adopt_decision(&mut input, &target.path, decision);
    }
    let outcome = match terminal_outcome(env, node, target, &configured, requested, headless, tool)?
    {
        WriteOutcome::Settled(outcome) => outcome,
        WriteOutcome::Review if context.get::<bool>("hasUI")? == Some(true) => {
            let preview = match edit {
                Some(contents) => prepare_edit_preview(env, formatter, &target.path, &contents),
                None => prepare_write_preview(env, fs, formatter, &target.path, &normalized),
            };
            let Ok(Some(preview)) = preview else {
                return Ok(ToolDecision::Delegate);
            };
            let relative = matches!(tool, ReviewTool::Edit)
                .then(|| relative_edit_target(env, node, target))
                .flatten();
            let display = relative.as_deref().unwrap_or_else(|| {
                if matches!(tool, ReviewTool::Edit) || requested.is_empty() {
                    &target.path
                } else {
                    requested
                }
            });
            let Some(review) = DestinationReview::prepare_mutation(
                event,
                cwd,
                &target.path,
                display,
                &normalized,
                preview,
                tool,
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

fn relative_edit_target(env: Env, node: &NodeHost, target: &PathTrustResponse) -> Option<String> {
    let relative = node
        .file_system()
        .relative(&env, &target.cwd, &target.path)
        .ok()?;
    let outside = relative == ".."
        || relative.starts_with("../")
        || relative.starts_with('/')
        || (!target.cwd.starts_with('/')
            && (relative.starts_with("..\\")
                || relative.starts_with('\\')
                || matches!(relative.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())));
    (!outside && !relative.is_empty()).then_some(relative)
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
    tool: ReviewTool,
) -> Result<WriteOutcome> {
    let name = tool.name();
    if matches!(configured, ScopedDecision::Deny(_))
        || (target.decision == PermissionDecision::Deny && !target.aiignore_match)
    {
        return Ok(WriteOutcome::Settled(TerminalOutcome::denied(
            "deny_pattern",
            format!("Blocked {name}: arguments match a configured deny rule."),
        )));
    }
    if target.decision == PermissionDecision::Deny {
        let ignore = node
            .file_system()
            .join(&env, target.cwd.clone(), ".aiignore")?;
        let display = if requested.is_empty() { "." } else { requested };
        return Ok(WriteOutcome::Settled(TerminalOutcome::denied(
            "deny_aiignore",
            format!("Blocked {name}: {display} is matched by {ignore}."),
        )));
    }
    if let Some(diagnostic) = &target.diagnostic {
        return Ok(WriteOutcome::Settled(TerminalOutcome::denied(
            "deny_policy_error",
            format!("Blocked {name}: {diagnostic}"),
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
            format!(
                "Blocked {name}: file edits require explicit interactive permission or an allow rule."
            ),
        ))),
        Ok(false) => Ok(WriteOutcome::Review),
        Err(_) => Ok(WriteOutcome::Delegate),
    }
}
