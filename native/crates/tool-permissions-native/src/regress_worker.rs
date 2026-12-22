//! ECMAScript code-unit matching, called from the isolated matcher worker.

use crate::{
    contract::PermissionDecision,
    policy::{self, WorkerPolicyError},
};
use napi::{Env, bindgen_prelude::Unknown};
use napi_derive::napi;
use regress::Regex;

#[napi(string_enum = "snake_case")]
pub enum MatchOutcome {
    Match,
    NoMatch,
}

pub(crate) fn match_pattern(
    pattern: &[u16],
    subject: &[u16],
) -> Result<MatchOutcome, regress::Error> {
    let regex = compile(pattern.iter().copied())?;
    Ok(if regex.find_from_ucs2(subject, 0).next().is_some() {
        MatchOutcome::Match
    } else {
        MatchOutcome::NoMatch
    })
}

#[napi(object)]
pub struct PolicySource {
    pub source: Option<String>,
}

#[napi(discriminant = "kind", discriminant_case = "snake_case")]
pub enum ScopedPolicyOutcome {
    Decision { decision: PermissionDecision },
    Diagnostic { index: u32 },
}

#[derive(Clone, Copy)]
#[napi(string_enum = "snake_case")]
pub enum WorkerFailure {
    Timeout,
    Cancelled,
    Unavailable,
}

impl WorkerFailure {
    pub(crate) fn from_rejection(value: Unknown) -> Self {
        use napi::JsValue;
        match value
            .coerce_to_object()
            .and_then(|object| object.get::<String>("kind"))
        {
            Ok(Some(kind)) if kind == "timeout" => Self::Timeout,
            Ok(Some(kind)) if kind == "cancelled" => Self::Cancelled,
            _ => Self::Unavailable,
        }
    }

    pub(crate) fn audit_reason(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Cancelled => "cancelled",
            Self::Unavailable => "worker_failure",
        }
    }
}

pub(crate) fn evaluate_scopes(
    env: Env,
    sources: &[PolicySource],
    tool: &str,
    input: Unknown,
) -> napi::Result<ScopedPolicyOutcome> {
    for (index, policy) in sources.iter().enumerate() {
        let decision = match &policy.source {
            Some(source) => policy::evaluate_in_worker(env, source, tool, input),
            None => return diagnostic(index),
        };
        match decision {
            Ok(PermissionDecision::Ask) => {}
            Ok(decision) => return Ok(ScopedPolicyOutcome::Decision { decision }),
            Err(WorkerPolicyError::Invalid(_)) => return diagnostic(index),
            Err(WorkerPolicyError::Host(error)) => return Err(error),
        }
    }
    Ok(ScopedPolicyOutcome::Decision {
        decision: PermissionDecision::Ask,
    })
}

fn diagnostic(index: usize) -> napi::Result<ScopedPolicyOutcome> {
    let index = u32::try_from(index)
        .map_err(|_| napi::Error::from_reason("Policy scope index is out of range"))?;
    Ok(ScopedPolicyOutcome::Diagnostic { index })
}

pub(crate) fn compile(pattern: impl Iterator<Item = u16> + Clone) -> Result<Regex, regress::Error> {
    Regex::from_unicode(pattern.map(u32::from), "")
}
