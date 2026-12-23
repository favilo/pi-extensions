//! Bind an edited rule check to the same bounded worker and signal as its review.

use crate::{
    contract::PermissionDecision,
    registration::{PolicyWorkerPromise, PolicyWorkerReply, PolicyWorkerRequest},
    regress_worker::{PolicySource, ScopedPolicyOutcome},
    rule_save,
};
use napi::{
    Env, JsValue, Result,
    bindgen_prelude::{Function, FunctionRef, Object},
};
use std::rc::Rc;

#[derive(Clone)]
pub(crate) struct RuleWorker(Rc<FunctionRef<PolicyWorkerRequest, PolicyWorkerPromise>>);

impl RuleWorker {
    pub(crate) fn from_bridge(bridge: &Object) -> Result<Option<Self>> {
        bridge
            .get::<Function<PolicyWorkerRequest, PolicyWorkerPromise>>("evaluatePolicy")?
            .map(|worker| {
                worker
                    .create_ref()
                    .map(|reference| Self(Rc::new(reference)))
            })
            .transpose()
    }

    pub(crate) fn bind(&self, env: Env, signal: Object) -> Result<BoundRuleWorker> {
        let worker = self.clone();
        let validate =
            env.create_function_from_closure("validateEditedPermissionRule", move |ctx| {
                let source: String = ctx.get(0)?;
                let signal: Object<'static> = ctx.this()?;
                let input = Object::new(ctx.env)?.to_unknown();
                worker.0.borrow_back(ctx.env)?.call(PolicyWorkerRequest {
                    sources: vec![PolicySource {
                        source: Some(source),
                    }],
                    tool: "write".into(),
                    inputs: vec![input],
                    commands: Vec::new(),
                    signal: Some(signal),
                })
            })?;
        Ok(BoundRuleWorker(Rc::new(
            validate.bind(signal)?.create_ref()?,
        )))
    }
}

#[derive(Clone)]
pub(crate) struct BoundRuleWorker(Rc<FunctionRef<String, PolicyWorkerPromise>>);

impl BoundRuleWorker {
    pub(super) fn check(&self, env: Env, rule_json: &str) -> Result<PolicyWorkerPromise> {
        let source = rule_save::validation_policy(rule_json)
            .map_err(|_| napi::Error::from_reason("Invalid edited permission rule"))?;
        self.0.borrow_back(&env)?.call(source)
    }
}

pub(super) struct ValidatedEditedRule(String);

impl ValidatedEditedRule {
    pub(super) fn accept(rule_json: String, reply: &PolicyWorkerReply) -> Option<Self> {
        if reply.failure.is_some() {
            return None;
        }
        match reply.outcomes.as_deref()? {
            [
                ScopedPolicyOutcome::Decision {
                    decision: PermissionDecision::Ask,
                    scope_index: None,
                }
                | ScopedPolicyOutcome::Decision {
                    decision: PermissionDecision::Allow,
                    scope_index: Some(0),
                },
            ] => Some(Self(rule_json)),
            _ => None,
        }
    }

    pub(super) fn into_json(self) -> String {
        self.0
    }
}
