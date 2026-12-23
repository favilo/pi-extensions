//! Prepare and settle read-family policy checks without re-resolving the path.

use super::{
    PathAudit, ReadCall, ReadPresentation, ReadStart, Scope, adopt_decision, normalized_arguments,
};
use crate::{
    regress_worker::{PolicySource, ScopedPolicyOutcome, WorkerFailure},
    tool_call::{
        ToolDecision,
        review::ReviewTool,
        scope::{PolicySnapshot, WorkerScopedDecision, worker_scope_decision},
    },
};
use napi::{
    Env, JsValue, Result,
    bindgen_prelude::{JsObjectValue, Object, Unknown},
};
use pi_api::{NodeHost, ProjectConfig};

pub(crate) enum ReadWorkerStart {
    Ready(PreparedReadWorker),
    Denied(ToolDecision),
    Unsupported,
}

pub(crate) struct PreparedReadWorker {
    pub(crate) arguments: Unknown<'static>,
    pub(crate) policy: WorkerRead,
}

pub(crate) struct WorkerRead {
    call: ReadCall,
    snapshots: Vec<PolicySnapshot>,
}

impl WorkerRead {
    pub(crate) fn prepare(
        env: Env,
        node: &NodeHost,
        project: &ProjectConfig,
        event: &Object<'static>,
        context: &Object,
        tool: ReviewTool,
    ) -> Result<ReadWorkerStart> {
        let input: Object = event.get_named_property("input")?;
        let call = match ReadCall::prepare(env, node, project, &input, context, tool)? {
            ReadStart::Ready(call) => call,
            ReadStart::Denied(decision) => return Ok(ReadWorkerStart::Denied(decision)),
        };
        let Ok(Some((arguments, _))) = normalized_arguments(env, &input, &call.target.path) else {
            return Ok(ReadWorkerStart::Unsupported);
        };
        let snapshots = Scope {
            env: &env,
            fs: node.file_system(),
            project,
        }
        .snapshots(&call.target.cwd)?;
        Ok(ReadWorkerStart::Ready(PreparedReadWorker {
            arguments: arguments.to_unknown(),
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
        presentation: ReadPresentation<'_, '_>,
        outcome: std::result::Result<&ScopedPolicyOutcome, WorkerFailure>,
    ) -> Result<ToolDecision> {
        let Self { call, snapshots } = self;
        let mut input = presentation.event.get_named_property("input")?;
        let configured = match outcome.and_then(|outcome| worker_scope_decision(snapshots, outcome))
        {
            Ok(WorkerScopedDecision::Decision(decision)) => Ok(decision),
            Ok(WorkerScopedDecision::Diagnostic(diagnostic)) => Err(diagnostic),
            Err(cause) => {
                let audit =
                    PathAudit::new(presentation.env, presentation.node, call.tool, &call.cwd);
                let decision = audit.deny_worker(&call.target.path, cause);
                return adopt_decision(&mut input, &call.target.path, decision);
            }
        };
        call.settle(presentation, input, configured)
    }
}
