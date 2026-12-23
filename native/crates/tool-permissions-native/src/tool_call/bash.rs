//! Main-session Bash authorization. Parsing and policy checks never run the command.

mod worker;

pub(crate) use worker::WorkerBash;

use super::{
    ToolDecision, argument_snapshot,
    review::BashReview,
    scope::{PolicyError, Scope, ScopedDecision},
};
use crate::{
    audit::storage::append_permission_record,
    contract::ParsedSubcommand,
    lifecycle_callbacks::yolo_mode_enabled,
    parser::{BashParseFailure, parse_subcommands},
    policy::{ArgumentPolicy, decision_for_arguments},
    rule_save::destination::PolicyScope,
};
use napi::{
    Env, Result,
    bindgen_prelude::{JsObjectValue, Object},
};
use pi_api::{NodeHost, ProjectConfig};
use serde_json::{Value, json};

pub(crate) fn authorize(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    event: &Object,
    context: &Object,
    tui_available: bool,
) -> Result<ToolDecision> {
    let input: Object = event.get_named_property("input")?;
    let Ok(Some(command)) = input.get::<String>("command") else {
        return Ok(ToolDecision::Delegate);
    };
    let cwd: String = context.get_named_property("cwd")?;
    let Ok(scoped_cwd) = node.file_system().realpath(&env, &cwd) else {
        return Ok(ToolDecision::Delegate);
    };
    let scope = Scope {
        env: &env,
        fs: node.file_system(),
        project,
    };
    // Only diagnostics from the full argument lookup gate the final decision.
    // The command-only lookups below independently determine Bash policy.
    let Ok(Some(snapshot)) = argument_snapshot(env, &input) else {
        return Ok(ToolDecision::Delegate);
    };
    let diagnostic = match scope.decide(&scoped_cwd, |source| {
        decision_for_arguments(env, source, &snapshot, &input, ArgumentPolicy::Bash)
    }) {
        Ok(_) => None,
        Err(PolicyError::Diagnostic(diagnostic)) => Some(diagnostic),
        Err(_) => return Ok(ToolDecision::Delegate),
    };

    let call = BashCall {
        command,
        cwd,
        snapshot,
    };
    let mut audit = call.audit();
    let rules = CommandRules {
        scope: &scope,
        node,
        cwd: &scoped_cwd,
        warning_pending: diagnostic.is_some(),
    };
    let Ok(decision) = evaluate_command(
        |command| rules.for_command(command),
        || parse_subcommands(&call.command),
        &mut audit,
    ) else {
        return Ok(ToolDecision::Delegate);
    };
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

struct BashCall {
    command: String,
    cwd: String,
    snapshot: Value,
}

#[derive(Clone, Copy)]
struct BashPresentation<'a, 'js> {
    env: Env,
    node: &'a NodeHost,
    event: &'a Object<'js>,
    context: &'a Object<'js>,
    tui_available: bool,
}

impl BashCall {
    fn audit(&self) -> BashAudit<'_> {
        BashAudit {
            command: &self.command,
            cwd: &self.cwd,
            records: Vec::new(),
        }
    }

    fn finish(
        &self,
        presentation: BashPresentation<'_, '_>,
        decision: BashDecision,
        diagnostic: Option<super::scope::PolicyDiagnostic>,
        mut audit: BashAudit<'_>,
    ) -> Result<ToolDecision> {
        let BashPresentation {
            env,
            node,
            event,
            context,
            tui_available,
        } = presentation;
        let Self {
            command,
            cwd,
            snapshot,
        } = self;
        if let Some(diagnostic) = diagnostic {
            if context.get::<bool>("hasUI")? == Some(false) {
                audit.flush(env, node);
                return Ok(ToolDecision::Deny(
                    diagnostic.block_headless(env, node, cwd).into(),
                ));
            }
            let decision =
                diagnostic.into_decision(env, node, event, context, cwd.clone(), tui_available)?;
            if !matches!(decision, ToolDecision::Delegate) {
                audit.flush(env, node);
            }
            return Ok(decision);
        }
        let decision = match decision {
            BashDecision::Allow(source) => {
                audit.add(json!({"decision": "allow_pattern", "reason": source.as_str()}));
                ToolDecision::Allow
            }
            BashDecision::Deny(reason) => {
                audit.add(json!({"decision": "deny_pattern", "reason": reason}));
                ToolDecision::Deny(reason.into())
            }
            BashDecision::Ask(subcommands) => match context.get::<bool>("hasUI")? {
                Some(false) => {
                    let reason = "Blocked bash command: command requires explicit interactive permission or an allow rule.";
                    audit.add(json!({"decision": "deny_no_ui", "reason": reason}));
                    ToolDecision::Deny(reason.into())
                }
                Some(true) => {
                    let Some(review) = BashReview::prepare(
                        event,
                        cwd.clone(),
                        command.clone(),
                        snapshot,
                        subcommands,
                    )?
                    else {
                        return Ok(ToolDecision::Delegate);
                    };
                    review.into_review(context, tui_available)?
                }
                None => return Ok(ToolDecision::Delegate),
            },
        };
        if !matches!(decision, ToolDecision::Delegate) {
            audit.flush(env, node);
        }
        Ok(decision)
    }
}

enum BashDecision {
    Allow(AllowSource),
    Deny(String),
    Ask(Vec<String>),
}

#[derive(Clone, Copy)]
enum AllowSource {
    Policy(PolicyScope),
    Yolo,
}

impl AllowSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Policy(scope) => scope.as_str(),
            Self::Yolo => "yolo_mode",
        }
    }
}

#[derive(Clone, Copy)]
enum CommandRule {
    Allow(AllowSource),
    Deny(PolicyScope),
    Ask(Option<PolicyScope>),
}

impl CommandRule {
    fn audit_fields(self) -> (&'static str, &'static str) {
        match self {
            Self::Allow(source) => ("allow", source.as_str()),
            Self::Deny(scope) => ("deny", scope.as_str()),
            Self::Ask(scope) => ("ask", scope.map_or("none", PolicyScope::as_str)),
        }
    }
}

fn evaluate_command<E>(
    mut lookup: impl FnMut(&str) -> std::result::Result<CommandRule, E>,
    parse: impl FnOnce() -> std::result::Result<Vec<ParsedSubcommand>, BashParseFailure>,
    audit: &mut BashAudit,
) -> std::result::Result<BashDecision, E> {
    let raw = lookup(audit.command)?;
    if let CommandRule::Deny(source) = raw {
        let reason = "Blocked bash command: arguments match a configured deny rule.";
        audit.add(json!({"decision": "deny", "reason": reason, "source": source.as_str()}));
        return Ok(BashDecision::Deny(reason.into()));
    }
    let subcommands = match parse() {
        Ok(subcommands) => subcommands,
        Err(error) => {
            let reason = format!(
                "Bash command contains unsupported syntax ({error}) and requires explicit permission."
            );
            audit.add(json!({"decision": "ask", "reason": reason}));
            return Ok(BashDecision::Ask(Vec::new()));
        }
    };
    let mut has_ask = false;
    let mut source = match raw {
        CommandRule::Allow(source) => Some(source),
        _ => None,
    };
    for sub in &subcommands {
        let rule = lookup(&sub.normalized)?;
        let (decision, rule_source) = rule.audit_fields();
        audit.add(json!({
            "decision": decision, "source": rule_source, "subcommand": sub.normalized,
            "span": { "start": sub.start, "end": sub.end },
        }));
        match rule {
            CommandRule::Deny(_) => {
                let reason = format!(
                    "Blocked bash command: subcommand \"{}\" matches a configured deny rule.",
                    sub.normalized
                );
                audit.add(json!({"decision": "deny", "deniedSubcommand": sub.normalized, "reason": reason}));
                return Ok(BashDecision::Deny(reason));
            }
            CommandRule::Allow(allowed_source) => source = Some(allowed_source),
            CommandRule::Ask(_) => has_ask = true,
        }
    }
    if let Some(source) = source.filter(|_| !has_ask) {
        audit.add(json!({"decision": "allow", "source": source.as_str()}));
        Ok(BashDecision::Allow(source))
    } else {
        audit.add(json!({"decision": "ask"}));
        Ok(BashDecision::Ask(
            subcommands.into_iter().map(|sub| sub.normalized).collect(),
        ))
    }
}

struct CommandRules<'a> {
    scope: &'a Scope<'a>,
    node: &'a NodeHost,
    cwd: &'a str,
    warning_pending: bool,
}

impl CommandRules<'_> {
    fn for_command(&self, command: &str) -> std::result::Result<CommandRule, PolicyError> {
        let Self {
            scope, node, cwd, ..
        } = self;
        let mut arguments = Object::new(scope.env)?;
        arguments.set_named_property("command", command)?;
        let snapshot = json!({"command": command});
        match scope.decide(cwd, |source| {
            decision_for_arguments(
                *scope.env,
                source,
                &snapshot,
                &arguments,
                ArgumentPolicy::Bash,
            )
        }) {
            Ok(ScopedDecision::Allow(scope)) => Ok(CommandRule::Allow(AllowSource::Policy(scope))),
            Ok(ScopedDecision::Deny(scope)) => Ok(CommandRule::Deny(scope)),
            Ok(ScopedDecision::Ask) if yolo_mode_enabled(node, *scope.env)? => {
                Ok(CommandRule::Allow(AllowSource::Yolo))
            }
            Ok(ScopedDecision::Ask) => Ok(CommandRule::Ask(None)),
            Err(PolicyError::Diagnostic(diagnostic)) if self.warning_pending => {
                Ok(CommandRule::Ask(Some(diagnostic.scope())))
            }
            Err(error) => Err(error),
        }
    }
}

// Buffer records until this route owns the decision. The transitional handler
// produces its own audit records if native evaluation cannot settle the call.
struct BashAudit<'a> {
    command: &'a str,
    cwd: &'a str,
    records: Vec<Value>,
}

impl BashAudit<'_> {
    fn add(&mut self, mut record: Value) {
        record["tool"] = "bash".into();
        record["command"] = self.command.into();
        record["cwd"] = self.cwd.into();
        self.records.push(record);
    }

    fn flush(self, env: Env, node: &NodeHost) {
        for record in self.records {
            append_permission_record(env, node, record);
        }
    }
}
