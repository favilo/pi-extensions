//! Native authorization for the write performed by a subagent context export.

use super::{
    ToolDecision,
    path::PathAudit,
    review::{DestinationReview, ReviewTool},
    scope::{
        PolicyDiagnostic, PolicyError, PolicySnapshot, Scope, ScopedDecision, WorkerScopedDecision,
        worker_scope_decision,
    },
};
use crate::regress_worker::{PolicySource, ScopedPolicyOutcome, WorkerFailure};
use napi::{
    Env, JsValue, Result,
    bindgen_prelude::{JsObjectValue, Object, Unknown},
};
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
) -> Result<ToolDecision> {
    let input: Object = event.get_named_property("input")?;
    let call = match ExportCall::prepare(env, node, project, &input, context)? {
        ExportStart::Ready(call) => call,
        ExportStart::Denied(decision) => return Ok(decision),
    };
    let policy = Scope {
        env: &env,
        fs: node.file_system(),
        project,
    };
    let configured = match policy.decide(&call.scope_cwd, |source| {
        crate::policy::decision_for_scoped_write(env, source, &call.path)
    }) {
        Ok(decision) => Ok(decision),
        Err(PolicyError::Diagnostic(diagnostic)) => Err(diagnostic),
        Err(_) => return Ok(ToolDecision::Delegate),
    };
    call.settle(
        ExportPresentation {
            env,
            node,
            event,
            context,
            tui_available,
        },
        input,
        configured,
    )
}

struct ExportCall {
    cwd: String,
    scope_cwd: String,
    path: String,
    requested: String,
}

enum ExportStart {
    Ready(ExportCall),
    Denied(ToolDecision),
}

#[derive(Clone, Copy)]
pub(crate) struct ExportPresentation<'a, 'js> {
    pub(crate) env: Env,
    pub(crate) node: &'a NodeHost,
    pub(crate) event: &'a Object<'js>,
    pub(crate) context: &'a Object<'js>,
    pub(crate) tui_available: bool,
}

impl ExportCall {
    fn prepare(
        env: Env,
        node: &NodeHost,
        project: &ProjectConfig,
        input: &Object,
        context: &Object,
    ) -> Result<ExportStart> {
        let cwd: String = context.get_named_property("cwd")?;
        let raw: String = input.get_named_property("full_context")?;
        let requested = raw.strip_prefix('@').unwrap_or(&raw);
        let target = match crate::path_trust::evaluate_in_session(
            env,
            node.file_system(),
            project,
            "write",
            &cwd,
            requested,
        ) {
            Ok(target) => target,
            Err(error) => {
                let reason = format!("Blocked write: {error}");
                PathAudit::new(env, node, ReviewTool::Write, &cwd).record(
                    None,
                    "deny_path_resolution",
                    Some(&reason),
                );
                return Ok(ExportStart::Denied(ToolDecision::Deny(reason.into())));
            }
        };
        // An export uses the resolved path as its write argument. The existing
        // export contract does not grant permission based on containment alone.
        Ok(ExportStart::Ready(Self {
            cwd,
            scope_cwd: target.cwd,
            path: target.path,
            requested: requested.to_owned(),
        }))
    }

    fn settle(
        self,
        presentation: ExportPresentation<'_, '_>,
        mut input: Object,
        configured: std::result::Result<ScopedDecision, PolicyDiagnostic>,
    ) -> Result<ToolDecision> {
        let ExportPresentation {
            env,
            node,
            event,
            context,
            tui_available,
        } = presentation;
        let Self {
            cwd,
            path,
            requested,
            ..
        } = self;
        let (decision, label, reason) = match configured {
            Ok(ScopedDecision::Allow(_)) => (ToolDecision::Allow, "allow_pattern", None),
            Ok(ScopedDecision::Deny(_)) => (
                ToolDecision::Deny(CONFIGURED_DENY.into()),
                "deny_pattern",
                Some(CONFIGURED_DENY),
            ),
            Ok(ScopedDecision::Ask) => {
                match crate::lifecycle_callbacks::yolo_mode_enabled(node, env) {
                    Ok(true) => (ToolDecision::Allow, "allow_pattern", None),
                    Ok(false)
                        if matches!(context.get_named_property::<bool>("hasUI"), Ok(false)) =>
                    {
                        (
                            ToolDecision::Deny(HEADLESS_DENY.into()),
                            "deny_no_ui",
                            Some(HEADLESS_DENY),
                        )
                    }
                    Ok(false) => {
                        let review = interactive_review(
                            event,
                            context,
                            &input,
                            &cwd,
                            &path,
                            &requested,
                            tui_available,
                        )?;
                        return adopt_export_path(&mut input, &path, review);
                    }
                    Err(_) => return Ok(ToolDecision::Delegate),
                }
            }
            Err(failure) => {
                let decision =
                    failure.into_decision(env, node, event, context, cwd, tui_available)?;
                return adopt_export_path(&mut input, &path, decision);
            }
        };
        input.set_named_property("full_context", &path)?;
        PathAudit::new(env, node, ReviewTool::Write, &cwd).record(Some(&path), label, reason);
        Ok(decision)
    }
}

pub(crate) enum ExportWorkerStart {
    Ready(PreparedExportWorker),
    Denied(ToolDecision),
}

pub(crate) struct PreparedExportWorker {
    pub(crate) arguments: Unknown<'static>,
    pub(crate) policy: WorkerExport,
}

pub(crate) struct WorkerExport {
    call: ExportCall,
    snapshots: Vec<PolicySnapshot>,
}

impl WorkerExport {
    pub(crate) fn prepare(
        env: Env,
        node: &NodeHost,
        project: &ProjectConfig,
        event: &Object<'static>,
        context: &Object,
    ) -> Result<ExportWorkerStart> {
        let input: Object = event.get_named_property("input")?;
        let call = match ExportCall::prepare(env, node, project, &input, context)? {
            ExportStart::Ready(call) => call,
            ExportStart::Denied(decision) => return Ok(ExportWorkerStart::Denied(decision)),
        };
        let snapshots = Scope {
            env: &env,
            fs: node.file_system(),
            project,
        }
        .snapshots(&call.scope_cwd)?;
        let mut args = Object::new(&env)?;
        args.set_named_property("path", &call.path)?;
        Ok(ExportWorkerStart::Ready(PreparedExportWorker {
            arguments: args.to_unknown(),
            policy: Self { call, snapshots },
        }))
    }

    pub(crate) fn take_sources(&mut self) -> Vec<PolicySource> {
        self.snapshots
            .iter_mut()
            .map(PolicySnapshot::take_source)
            .collect()
    }

    pub(crate) fn settle(
        self,
        presentation: ExportPresentation<'_, '_>,
        outcome: std::result::Result<&ScopedPolicyOutcome, WorkerFailure>,
    ) -> Result<ToolDecision> {
        let Self { call, snapshots } = self;
        let mut input = presentation.event.get_named_property("input")?;
        let configured = match outcome.and_then(|outcome| worker_scope_decision(snapshots, outcome))
        {
            Ok(WorkerScopedDecision::Decision(decision)) => Ok(decision),
            Ok(WorkerScopedDecision::Diagnostic(diagnostic)) => Err(diagnostic),
            Err(cause) => {
                let audit = PathAudit::new(
                    presentation.env,
                    presentation.node,
                    ReviewTool::Write,
                    &call.cwd,
                );
                let decision = audit.deny_worker(&call.path, cause);
                return adopt_export_path(&mut input, &call.path, decision);
            }
        };
        call.settle(presentation, input, configured)
    }
}

fn adopt_export_path(
    input: &mut Object,
    path: &str,
    decision: ToolDecision,
) -> Result<ToolDecision> {
    if !matches!(decision, ToolDecision::Delegate) {
        input.set_named_property("full_context", path)?;
    }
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
) -> Result<ToolDecision> {
    if context.get::<bool>("hasUI")? != Some(true) {
        return Ok(ToolDecision::Delegate);
    }
    let Some(review) = DestinationReview::prepare_export(event, input, cwd, path, requested)?
    else {
        return Ok(ToolDecision::Delegate);
    };
    review.into_review(context, tui_available)
}
