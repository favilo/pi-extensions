//! ECMAScript code-unit matching, called from the isolated matcher worker.

use crate::{
    contract::PermissionDecision,
    policy::{self, WorkerPolicyError},
};
use napi::{
    Env,
    bindgen_prelude::{Function, Unknown},
};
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
    Decision {
        decision: PermissionDecision,
        scope_index: Option<u32>,
    },
    Diagnostic {
        index: u32,
    },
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
    legacy_toml: &Function<String, Option<String>>,
) -> napi::Result<ScopedPolicyOutcome> {
    for (index, policy) in sources.iter().enumerate() {
        let Some(source) = &policy.source else {
            return diagnostic(index);
        };
        let decision = evaluate_source(env, source, tool, input, legacy_toml);
        match decision {
            Ok(PermissionDecision::Ask) => {}
            Ok(decision) => {
                return Ok(ScopedPolicyOutcome::Decision {
                    decision,
                    scope_index: Some(scope_index(index)?),
                });
            }
            Err(WorkerPolicyError::Invalid(_)) => return diagnostic(index),
            Err(WorkerPolicyError::Host(error)) => return Err(error),
        }
    }
    Ok(ScopedPolicyOutcome::Decision {
        decision: PermissionDecision::Ask,
        scope_index: None,
    })
}

fn evaluate_source(
    env: Env,
    source: &str,
    tool: &str,
    input: Unknown,
    legacy_toml: &Function<String, Option<String>>,
) -> Result<PermissionDecision, WorkerPolicyError> {
    let result = policy::evaluate_in_worker(env, source, tool, input);
    if !matches!(
        result,
        Err(WorkerPolicyError::Invalid(policy::PolicyDecodeError::Toml(
            _
        )))
    ) {
        return result;
    }
    let Some(projected) = legacy_toml.call(source.to_owned())? else {
        return result;
    };
    policy::evaluate_in_worker(env, &projected, tool, input).map_err(|error| match error {
        WorkerPolicyError::Invalid(policy::PolicyDecodeError::Toml(_)) => WorkerPolicyError::Host(
            napi::Error::from_reason("Could not represent legacy permission policy"),
        ),
        _ => error,
    })
}

fn diagnostic(index: usize) -> napi::Result<ScopedPolicyOutcome> {
    Ok(ScopedPolicyOutcome::Diagnostic {
        index: scope_index(index)?,
    })
}

fn scope_index(index: usize) -> napi::Result<u32> {
    u32::try_from(index).map_err(|_| napi::Error::from_reason("Policy scope index is out of range"))
}

pub(crate) fn compile(pattern: impl Iterator<Item = u16> + Clone) -> Result<Regex, regress::Error> {
    Regex::from_unicode(pattern.map(u32::from), "")
}
