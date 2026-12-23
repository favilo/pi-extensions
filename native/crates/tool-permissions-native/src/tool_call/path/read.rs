//! Native authorization for registered read-family tools.

mod worker;

pub(crate) use worker::{ReadWorkerStart, WorkerRead};

use super::{PathAudit, adopt_decision, normalized_arguments};
use crate::contract::{PathTrustResponse, PermissionDecision};
use crate::path_trust::evaluate_in_session;
use crate::policy::{ArgumentPolicy, decision_for_arguments};
use crate::rule_save::destination::PolicyScope;
use crate::tool_call::{
    ToolDecision,
    review::{DestinationReview, PolicyWarning, ReviewTool},
    scope::{PolicyDiagnostic, PolicyError, Scope, ScopedDecision},
};
use napi::bindgen_prelude::{JsObjectValue, Object};
use napi::{Env, Result};
use pi_api::{NodeFileSystem, NodeHost, ProjectConfig};

const EXTERNAL_DENIAL: &str = "accessing paths outside the project requires explicit interactive permission or an allow rule.";

pub(crate) fn authorize(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    event: &Object,
    context: &Object,
    tui_available: bool,
    tool: ReviewTool,
) -> Result<ToolDecision> {
    let input: Object = event.get_named_property("input")?;
    let call = match ReadCall::prepare(env, node, project, &input, context, tool)? {
        ReadStart::Ready(call) => call,
        ReadStart::Denied(decision) => return Ok(decision),
    };
    let Ok(Some((arguments, normalized))) = normalized_arguments(env, &input, &call.target.path)
    else {
        return Ok(ToolDecision::Delegate);
    };
    let policy = Scope {
        env: &env,
        fs: node.file_system(),
        project,
    };
    let configured = match policy.decide(&call.target.cwd, |source| {
        decision_for_arguments(env, source, &normalized, &arguments, ArgumentPolicy::Read)
    }) {
        Ok(configured) => Ok(configured),
        Err(PolicyError::Diagnostic(diagnostic)) => Err(diagnostic),
        // Undecidable policy remains at the legacy boundary.
        Err(_) => return Ok(ToolDecision::Delegate),
    };
    call.settle(
        ReadPresentation {
            env,
            node,
            project,
            event,
            context,
            tui_available,
        },
        input,
        configured,
    )
}

struct ReadCall {
    cwd: String,
    requested: String,
    target: PathTrustResponse,
    tool: ReviewTool,
}

enum ReadStart {
    Ready(ReadCall),
    Denied(ToolDecision),
}

#[derive(Clone, Copy)]
pub(crate) struct ReadPresentation<'a, 'js> {
    pub(crate) env: Env,
    pub(crate) node: &'a NodeHost,
    pub(crate) project: &'a ProjectConfig,
    pub(crate) event: &'a Object<'js>,
    pub(crate) context: &'a Object<'js>,
    pub(crate) tui_available: bool,
}

impl ReadCall {
    fn prepare(
        env: Env,
        node: &NodeHost,
        project: &ProjectConfig,
        input: &Object,
        context: &Object,
        tool: ReviewTool,
    ) -> Result<ReadStart> {
        let cwd: String = context.get_named_property("cwd")?;
        let requested = input
            .get::<String>("path")
            .ok()
            .flatten()
            .unwrap_or_default();
        let target = match evaluate_in_session(
            env,
            node.file_system(),
            project,
            tool.name(),
            &cwd,
            &requested,
        ) {
            Ok(target) => target,
            Err(error) => {
                let reason = format!("Blocked {}: {error}", tool.name());
                PathAudit::new(env, node, tool, &cwd).record(
                    None,
                    "deny_path_resolution",
                    Some(&reason),
                );
                return Ok(ReadStart::Denied(ToolDecision::Deny(reason.into())));
            }
        };
        Ok(ReadStart::Ready(Self {
            cwd,
            requested,
            target,
            tool,
        }))
    }

    fn settle(
        self,
        presentation: ReadPresentation<'_, '_>,
        mut input: Object,
        configured: std::result::Result<ScopedDecision, PolicyDiagnostic>,
    ) -> Result<ToolDecision> {
        let ReadPresentation {
            env,
            node,
            project,
            event,
            context,
            tui_available,
        } = presentation;
        let Self {
            cwd,
            requested,
            target,
            tool,
        } = self;
        let tool_name = tool.name();
        let fs = node.file_system();
        let audit = PathAudit::new(env, node, tool, &cwd);
        let headless = context.get::<bool>("hasUI")? == Some(false);
        let configured = match configured {
            Ok(configured) => configured,
            Err(diagnostic) => {
                let decision =
                    diagnostic.into_decision(env, node, event, context, cwd, tui_available)?;
                return adopt_decision(&mut input, &target.path, decision);
            }
        };
        let (decision, reason) = if matches!(configured, ScopedDecision::Deny(_))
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
                let decision = PolicyWarning::for_path(cwd, target.path.clone(), diagnostic, tool)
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
                    return allow_read(&audit, &mut input, &target.path, source);
                }
                None => return Ok(ToolDecision::Delegate),
                Some(false) => {}
            }
            if !headless {
                let policy = Scope {
                    env: &env,
                    fs,
                    project,
                };
                let Some(review) = external_review(event, context, &cwd, &target, &policy, tool)?
                else {
                    return Ok(ToolDecision::Delegate);
                };
                let decision = review.into_review(context, tui_available)?;
                return adopt_decision(&mut input, &target.path, decision);
            }
            (
                "deny_no_ui",
                format!("Blocked {tool_name}: {EXTERNAL_DENIAL}"),
            )
        };
        input.set_named_property("path", &target.path)?;
        audit.record(Some(&target.path), decision, Some(&reason));
        Ok(ToolDecision::Deny(reason.into()))
    }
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
    tool: ReviewTool,
) -> Result<Option<DestinationReview>> {
    if context.get::<bool>("hasUI")? != Some(true) {
        return Ok(None);
    }
    let user_policy = policy.user_policy_path()?;
    DestinationReview::prepare_read(event, cwd, target, &user_policy, tool)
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

fn allow_read(
    audit: &PathAudit,
    input: &mut Object,
    path: &str,
    source: Option<&str>,
) -> Result<ToolDecision> {
    input.set_named_property("path", path)?;
    if let Some(source) = source {
        audit.record(Some(path), "allow_pattern", Some(source));
    }
    Ok(ToolDecision::Allow)
}
