//! Authorize direct tool calls that do not have a built-in route.

use super::{
    ToolDecision, argument_snapshot,
    review::{CustomReview, review_id},
    scope::{
        PolicyError, PolicySnapshot, Scope, ScopedDecision, WorkerScopedDecision,
        worker_scope_decision,
    },
};
use crate::{
    audit::storage::append_permission_record,
    lifecycle_callbacks::yolo_mode_enabled,
    policy::{ArgumentPolicy, decision_for_arguments},
    regress_worker::{PolicySource, ScopedPolicyOutcome, WorkerFailure},
};
use napi::{
    Env, JsValue, Result, ValueType,
    bindgen_prelude::{FnArgs, Function, JsObjectValue, Object, Unknown},
};
use pi_api::{NodeHost, ProjectConfig, ToolCatalog};
use serde_json::json;

pub(crate) fn authorize(
    env: Env,
    node: &NodeHost,
    project: &ProjectConfig,
    catalog: &ToolCatalog,
    event: &Object,
    context: &Object,
    tui_available: bool,
) -> Result<ToolDecision> {
    let name: String = event.get_named_property("toolName")?;
    let Ok(Some(registered)) = catalog.contains(&env, &name) else {
        return Ok(ToolDecision::Delegate);
    };
    let cwd: String = context.get_named_property("cwd")?;
    if registered {
        let Ok(input) = event.get_named_property::<Unknown>("input") else {
            return Ok(ToolDecision::Delegate);
        };
        if !matches!(
            input.get_type()?,
            ValueType::Object
                | ValueType::Null
                | ValueType::Boolean
                | ValueType::Number
                | ValueType::String
        ) {
            return Ok(ToolDecision::Delegate);
        }
        let Ok(Some(snapshot)) = argument_snapshot(env, &input) else {
            return Ok(ToolDecision::Delegate);
        };
        let fs = node.file_system();
        let Ok(scoped_cwd) = fs.realpath(&env, &cwd) else {
            return Ok(ToolDecision::Delegate);
        };
        let scope = Scope {
            env: &env,
            fs,
            project,
        };
        match scope.decide(&scoped_cwd, |source| {
            decision_for_arguments(
                env,
                source,
                &snapshot,
                &input,
                ArgumentPolicy::RegisteredTool(&name),
            )
        }) {
            Ok(ScopedDecision::Allow(_)) => {
                return Ok(settle(env, node, &name, &cwd, "allow_pattern", None));
            }
            Ok(ScopedDecision::Deny(_)) => {
                let reason = format!("Blocked {name}: arguments match a configured deny rule.");
                return Ok(settle(env, node, &name, &cwd, "deny_pattern", Some(reason)));
            }
            Ok(ScopedDecision::Ask) => match yolo_mode_enabled(node, env) {
                Ok(true) => return Ok(settle(env, node, &name, &cwd, "allow_pattern", None)),
                Ok(false) => {}
                Err(_) => return Ok(ToolDecision::Delegate),
            },
            Err(PolicyError::Diagnostic(diagnostic)) => {
                return diagnostic.into_decision(env, node, event, context, cwd, tui_available);
            }
            Err(_) => return Ok(ToolDecision::Delegate),
        }
    }
    unmatched(
        env,
        node,
        CustomReviewRequest {
            event,
            context,
            name,
            cwd,
            registered,
            tui_available,
        },
    )
}

pub(crate) const WORKER_FAILURE: &str = "Could not complete permission policy evaluation.";

pub(crate) struct WorkerPolicy {
    pub(crate) name: String,
    pub(crate) cwd: String,
    snapshots: Vec<PolicySnapshot>,
}

pub(crate) enum CustomWorkerStart {
    Ready(WorkerPolicy),
    Immediate(ToolDecision),
}

impl WorkerPolicy {
    pub(crate) fn prepare(
        env: Env,
        node: &NodeHost,
        project: &ProjectConfig,
        catalog: &ToolCatalog,
        event: &Object,
        context: &Object,
        tui_available: bool,
    ) -> Result<CustomWorkerStart> {
        let name: String = event.get_named_property("toolName")?;
        let cwd: String = context.get_named_property("cwd")?;
        match catalog.contains(&env, &name)? {
            Some(true) => {}
            Some(false) => {
                return unmatched(
                    env,
                    node,
                    CustomReviewRequest {
                        event,
                        context,
                        name,
                        cwd,
                        registered: false,
                        tui_available,
                    },
                )
                .map(CustomWorkerStart::Immediate);
            }
            None => {
                return Ok(CustomWorkerStart::Immediate(ToolDecision::Deny(
                    WORKER_FAILURE.into(),
                )));
            }
        }
        let fs = node.file_system();
        let scoped_cwd = fs.realpath(&env, &cwd)?;
        let snapshots = Scope {
            env: &env,
            fs,
            project,
        }
        .snapshots(&scoped_cwd)?;
        Ok(CustomWorkerStart::Ready(Self {
            name,
            cwd,
            snapshots,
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
        outcome: std::result::Result<&ScopedPolicyOutcome, WorkerFailure>,
        tui_available: bool,
    ) -> Result<ToolDecision> {
        let Self {
            name,
            cwd,
            snapshots,
        } = self;
        let decision = match outcome.and_then(|outcome| worker_scope_decision(snapshots, outcome)) {
            Ok(WorkerScopedDecision::Decision(decision)) => decision,
            Ok(WorkerScopedDecision::Diagnostic(diagnostic)) => {
                return diagnostic.into_decision(env, node, event, context, cwd, tui_available);
            }
            Err(cause) => return Ok(worker_denial(env, node, &name, &cwd, cause)),
        };
        match decision {
            ScopedDecision::Allow(_) => Ok(settle(env, node, &name, &cwd, "allow_pattern", None)),
            ScopedDecision::Deny(_) => {
                let reason = format!("Blocked {name}: arguments match a configured deny rule.");
                Ok(settle(env, node, &name, &cwd, "deny_pattern", Some(reason)))
            }
            ScopedDecision::Ask if yolo_mode_enabled(node, env)? => {
                Ok(settle(env, node, &name, &cwd, "allow_pattern", None))
            }
            ScopedDecision::Ask => unmatched(
                env,
                node,
                CustomReviewRequest {
                    event,
                    context,
                    name,
                    cwd,
                    registered: true,
                    tui_available,
                },
            ),
        }
    }
}

pub(super) fn worker_denial(
    env: Env,
    node: &NodeHost,
    name: &str,
    cwd: &str,
    cause: WorkerFailure,
) -> ToolDecision {
    append_permission_record(
        env,
        node,
        json!({
            "tool": name, "cwd": cwd, "decision": "deny_policy_worker", "reason": cause.audit_reason(),
        }),
    );
    let reason = match cause {
        WorkerFailure::Cancelled => "Permission policy evaluation was cancelled.",
        _ => WORKER_FAILURE,
    };
    ToolDecision::Deny(reason.into())
}

struct CustomReviewRequest<'call, 'js> {
    event: &'call Object<'js>,
    context: &'call Object<'js>,
    name: String,
    cwd: String,
    registered: bool,
    tui_available: bool,
}

fn unmatched(
    env: Env,
    node: &NodeHost,
    review: CustomReviewRequest<'_, '_>,
) -> Result<ToolDecision> {
    let CustomReviewRequest {
        event,
        context,
        name,
        cwd,
        registered,
        tui_available,
    } = review;
    match context.get::<bool>("hasUI")? {
        Some(false) => {}
        Some(true) => {
            return prepare_review(env, event, name, cwd, registered)?
                .map_or(Ok(ToolDecision::Delegate), |review| {
                    review.into_review(context, tui_available)
                });
        }
        None => return Ok(ToolDecision::Delegate),
    }
    let reason = format!(
        "Blocked {name}: tool use requires explicit interactive permission or an allow rule."
    );
    Ok(settle(env, node, &name, &cwd, "deny_no_ui", Some(reason)))
}

fn prepare_review(
    env: Env,
    event: &Object,
    name: String,
    cwd: String,
    registered: bool,
) -> Result<Option<CustomReview>> {
    let Some(id) = review_id(event)? else {
        return Ok(None);
    };
    let input: Unknown = event.get_named_property("input")?;
    let json: Object = env.get_global()?.get_named_property("JSON")?;
    let stringify: Function<FnArgs<(Unknown, (), u32)>, Option<String>> =
        json.get_named_property("stringify")?;
    let input_json = stringify.call(FnArgs::from((input, (), 0)))?;
    let rendered = if input.get_type()? == napi::ValueType::String {
        input.coerce_to_string()?.into_utf8()?.into_owned()?
    } else {
        stringify
            .call(FnArgs::from((input, (), 2)))?
            .unwrap_or_default()
    };
    let text = compact_arguments(&rendered);
    let intro = if registered && name.starts_with("mcp__") {
        "pi wants to call a known MCP tool without a matching permission rule."
    } else {
        "pi wants to call a tool without a specific permission rule."
    };
    let rule_draft = if registered {
        input_json.as_deref().and_then(draft_rule)
    } else {
        None
    };
    Ok(Some(CustomReview {
        tool_call_id: id.into_string(),
        cwd,
        title: format!("Allow {name}?"),
        body: format!("{intro}\n\nTool: {name}\n\nArguments:\n{text}"),
        custom_tool: name,
        rule_draft,
    }))
}

fn draft_rule(input: &str) -> Option<std::collections::HashMap<String, String>> {
    let parsed: serde_json::Value = serde_json::from_str(input).ok()?;
    let draft: std::collections::HashMap<_, _> = parsed
        .as_object()?
        .keys()
        .filter(|key| !key.is_empty() && !key.contains('.') && *key != "__proto__")
        .map(|field| (field.clone(), "(?!)".to_owned()))
        .collect();
    (!draft.is_empty()).then_some(draft)
}

fn compact_arguments(text: &str) -> std::borrow::Cow<'_, str> {
    const MAX: usize = 8000;
    if text.is_empty() {
        return "(no arguments)".into();
    }
    if text.encode_utf16().count() <= MAX {
        return text.into();
    }
    let prefix: Vec<_> = text.encode_utf16().take(MAX).collect();
    format!("{}\n…", String::from_utf16_lossy(&prefix)).into()
}

fn settle(
    env: Env,
    node: &NodeHost,
    tool: &str,
    cwd: &str,
    decision: &str,
    reason: Option<String>,
) -> ToolDecision {
    let mut record = json!({"tool": tool, "cwd": cwd, "decision": decision});
    if let Some(reason) = &reason {
        record["reason"] = reason.as_str().into();
    }
    append_permission_record(env, node, record);
    reason.map_or(ToolDecision::Allow, |reason| {
        ToolDecision::Deny(reason.into())
    })
}
