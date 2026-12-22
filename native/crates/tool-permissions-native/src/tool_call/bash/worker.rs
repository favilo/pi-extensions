//! Batched permission checks for one Bash invocation. This code never executes it.

use super::{
    AllowSource, BashCall, BashDecision, BashPresentation, CommandRule, evaluate_command,
    parse_subcommands,
};
use crate::{
    contract::{ParsedSubcommand, PermissionDecision},
    lifecycle_callbacks::yolo_mode_enabled,
    parser::BashParseFailure,
    regress_worker::{PolicySource, ScopedPolicyOutcome, WorkerFailure},
    tool_call::{
        ToolDecision, argument_snapshot,
        custom::worker_denial,
        scope::{PolicySnapshot, Scope},
    },
};
use napi::{
    Env, Result,
    bindgen_prelude::{JsObjectValue, Object, Utf16String},
};
use pi_api::{NodeHost, ProjectConfig};

pub(crate) struct WorkerBash {
    call: BashCall,
    parsed: std::result::Result<Vec<ParsedSubcommand>, BashParseFailure>,
    snapshots: Vec<PolicySnapshot>,
}

pub(crate) struct BashWorkerJob {
    pub(crate) policy: WorkerBash,
    pub(crate) commands: Vec<Utf16String>,
}

impl WorkerBash {
    pub(crate) fn prepare(
        env: Env,
        node: &NodeHost,
        project: &ProjectConfig,
        event: &Object,
        context: &Object,
    ) -> Result<Option<BashWorkerJob>> {
        let input: Object = event.get_named_property("input")?;
        let Ok(Some(command)) = input.get::<String>("command") else {
            return Ok(None);
        };
        let Some(snapshot) = argument_snapshot(env, &input)? else {
            return Ok(None);
        };
        let cwd: String = context.get_named_property("cwd")?;
        let fs = node.file_system();
        let scoped_cwd = fs.realpath(&env, &cwd)?;
        let snapshots = Scope {
            env: &env,
            fs,
            project,
        }
        .snapshots(&scoped_cwd)?;
        let raw: Utf16String = input.get_named_property("command")?;
        let parsed = parse_subcommands(&command);
        let mut commands = vec![raw];
        if let Ok(subcommands) = &parsed {
            commands.extend(
                subcommands
                    .iter()
                    .map(|sub| Utf16String::from(sub.normalized.clone())),
            );
        }
        Ok(Some(BashWorkerJob {
            policy: Self {
                call: BashCall {
                    command,
                    cwd,
                    snapshot,
                },
                parsed,
                snapshots,
            },
            commands,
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
        env: Env,
        node: &NodeHost,
        event: &Object,
        context: &Object,
        outcome: std::result::Result<&[ScopedPolicyOutcome], WorkerFailure>,
        tui_available: bool,
    ) -> Result<ToolDecision> {
        let Self {
            call,
            parsed,
            snapshots,
        } = self;
        let fail = |cause| worker_denial(env, node, "bash", &call.cwd, cause);
        let outcomes = match outcome {
            Ok(outcomes) => outcomes,
            Err(cause) => return Ok(fail(cause)),
        };
        let Some((full, commands)) = outcomes.split_first() else {
            return Ok(fail(WorkerFailure::Unavailable));
        };
        let expected = parsed.as_ref().map_or(1, |commands| commands.len() + 1);
        if commands.len() != expected
            || outcomes
                .iter()
                .any(|outcome| !valid_scope(outcome, &snapshots))
        {
            return Ok(fail(WorkerFailure::Unavailable));
        }
        let full_diagnostic = match full {
            ScopedPolicyOutcome::Diagnostic { index } => Some(*index as usize),
            ScopedPolicyOutcome::Decision { .. } => None,
        };
        let mut audit = call.audit();
        let mut checks = commands.iter();
        let evaluated = evaluate_command(
            |_| {
                let outcome = checks.next().ok_or(CheckError::Unavailable)?;
                command_rule(outcome, &snapshots, full_diagnostic.is_some(), node, env)
            },
            || parsed,
            &mut audit,
        );
        let (decision, diagnostic) = match evaluated {
            Ok(decision) => (decision, full_diagnostic),
            Err(CheckError::Diagnostic(index)) => (BashDecision::Ask(Vec::new()), Some(index)),
            Err(CheckError::Unavailable) => return Ok(fail(WorkerFailure::Unavailable)),
        };
        let diagnostic = diagnostic
            .and_then(|index| snapshots.into_iter().nth(index))
            .map(PolicySnapshot::into_diagnostic);
        call.finish(
            BashPresentation {
                env,
                node,
                event,
                context,
                tui_available,
            },
            decision,
            diagnostic,
            audit,
        )
    }
}

fn valid_scope(outcome: &ScopedPolicyOutcome, snapshots: &[PolicySnapshot]) -> bool {
    match outcome {
        ScopedPolicyOutcome::Decision {
            decision: PermissionDecision::Ask,
            scope_index,
        } => scope_index.is_none(),
        ScopedPolicyOutcome::Decision { scope_index, .. } => {
            scope_index.is_some_and(|index| (index as usize) < snapshots.len())
        }
        ScopedPolicyOutcome::Diagnostic { index } => (*index as usize) < snapshots.len(),
    }
}

#[derive(Debug, thiserror::Error)]
enum CheckError {
    #[error("Bash policy check is unavailable")]
    Unavailable,
    #[error("Bash policy scope {0} needs attention")]
    Diagnostic(usize),
}

fn command_rule(
    outcome: &ScopedPolicyOutcome,
    snapshots: &[PolicySnapshot],
    warning_pending: bool,
    node: &NodeHost,
    env: Env,
) -> std::result::Result<CommandRule, CheckError> {
    match outcome {
        ScopedPolicyOutcome::Decision {
            decision: PermissionDecision::Ask,
            ..
        } => {
            let enabled = yolo_mode_enabled(node, env).map_err(|_| CheckError::Unavailable)?;
            Ok(if enabled {
                CommandRule::Allow(AllowSource::Yolo)
            } else {
                CommandRule::Ask(None)
            })
        }
        ScopedPolicyOutcome::Decision {
            decision,
            scope_index,
        } => {
            let scope = scope_index
                .and_then(|index| snapshots.get(index as usize))
                .map(PolicySnapshot::scope)
                .ok_or(CheckError::Unavailable)?;
            Ok(if *decision == PermissionDecision::Allow {
                CommandRule::Allow(AllowSource::Policy(scope))
            } else {
                CommandRule::Deny(scope)
            })
        }
        ScopedPolicyOutcome::Diagnostic { index } if warning_pending => Ok(CommandRule::Ask(
            snapshots.get(*index as usize).map(PolicySnapshot::scope),
        )),
        ScopedPolicyOutcome::Diagnostic { index } => Err(CheckError::Diagnostic(*index as usize)),
    }
}
