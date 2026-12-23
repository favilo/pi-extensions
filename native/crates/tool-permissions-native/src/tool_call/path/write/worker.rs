//! Resolve and snapshot mutation inputs before the worker; never mutate files here.

use super::{
    Destination, MutationPresentation, PathAudit, PreparedMutation, adopt_decision,
    normalized_arguments, resolve_destination, settle_mutation,
};
use crate::{
    regress_worker::{PolicySource, ScopedPolicyOutcome, WorkerFailure},
    tool_call::{
        ToolDecision,
        review::ReviewTool,
        scope::{PolicySnapshot, Scope, WorkerScopedDecision, worker_scope_decision},
    },
};
use napi::{
    Env, JsValue, Result,
    bindgen_prelude::{JsObjectValue, Object, Unknown},
};
use pi_api::{EditContents, NodeHost, ProjectConfig};

pub(crate) struct PreflightedEdit {
    pub(crate) destination: Destination,
    pub(crate) contents: EditContents,
}

pub(crate) enum WorkerMutationTarget {
    Write,
    Edit(Box<PreflightedEdit>),
}

pub(crate) enum MutationWorkerStart {
    Ready(PreparedMutationWorker),
    Denied(ToolDecision),
    Unsupported,
}

pub(crate) struct PreparedMutationWorker {
    pub(crate) arguments: Unknown<'static>,
    pub(crate) policy: WorkerMutation,
}

pub(crate) struct WorkerMutation {
    destination: Destination,
    tool: ReviewTool,
    edit: Option<EditContents>,
    normalized: serde_json::Value,
    snapshots: Vec<PolicySnapshot>,
}

impl WorkerMutation {
    pub(crate) fn prepare(
        env: Env,
        node: &NodeHost,
        project: &ProjectConfig,
        event: &Object<'static>,
        context: &Object,
        mutation: WorkerMutationTarget,
    ) -> Result<MutationWorkerStart> {
        let input: Object = event.get_named_property("input")?;
        let (destination, tool, edit) = match mutation {
            WorkerMutationTarget::Write => {
                let tool = ReviewTool::Write;
                let cwd = context.get_named_property("cwd")?;
                let destination = match resolve_destination(env, node, project, &input, cwd, tool) {
                    Ok(destination) => destination,
                    Err(denial) => {
                        return Ok(MutationWorkerStart::Denied(ToolDecision::Deny(
                            denial.0.into(),
                        )));
                    }
                };
                (destination, tool, None)
            }
            WorkerMutationTarget::Edit(edit) => {
                let PreflightedEdit {
                    destination,
                    contents,
                } = *edit;
                (destination, ReviewTool::Edit, Some(contents))
            }
        };
        let Ok(Some((arguments, normalized))) =
            normalized_arguments(env, &input, &destination.target.path)
        else {
            return Ok(MutationWorkerStart::Unsupported);
        };
        let snapshots = Scope {
            env: &env,
            fs: node.file_system(),
            project,
        }
        .snapshots(&destination.target.cwd)?;
        Ok(MutationWorkerStart::Ready(PreparedMutationWorker {
            arguments: arguments.to_unknown(),
            policy: Self {
                destination,
                tool,
                edit,
                normalized,
                snapshots,
            },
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
        presentation: MutationPresentation<'_, '_>,
        outcome: std::result::Result<&ScopedPolicyOutcome, WorkerFailure>,
    ) -> Result<ToolDecision> {
        let Self {
            destination,
            tool,
            edit,
            normalized,
            snapshots,
        } = self;
        let mut input = presentation.event.get_named_property("input")?;
        let configured = match outcome.and_then(|outcome| worker_scope_decision(snapshots, outcome))
        {
            Ok(WorkerScopedDecision::Decision(decision)) => Ok(decision),
            Ok(WorkerScopedDecision::Diagnostic(diagnostic)) => Err(diagnostic),
            Err(cause) => {
                let audit =
                    PathAudit::new(presentation.env, presentation.node, tool, &destination.cwd);
                let decision = audit.deny_worker(&destination.target.path, cause);
                return adopt_decision(&mut input, &destination.target.path, decision);
            }
        };
        settle_mutation(
            presentation,
            PreparedMutation {
                destination: &destination,
                tool,
                edit,
                normalized,
            },
            input,
            configured,
        )
    }
}
