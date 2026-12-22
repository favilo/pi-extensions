mod compatibility;

use crate::contract::{
    EvaluateRequest, EvaluateResponse, NativeOperation, PermissionDecision,
    PermissionEvaluationRequest, PermissionOrchestrationRequest, PermissionOrchestrationResponse,
    PolicyPermission, PolicyRequest, PolicyResponse,
};
use compatibility::LegacyInput;
use napi::{
    Env, JsValue,
    bindgen_prelude::{Object, Unknown},
};
use pi_api::JsRegExp;
use regex::Regex;
use std::{borrow::Cow, collections::HashMap};
use toml::{Value, map::Map};

pub fn parse(request: PolicyRequest) -> PolicyResponse {
    match decode(&request.source) {
        Ok(permissions) => response(request.nonce, true, "", "", permissions),
        Err(detail) => response(
            request.nonce,
            false,
            "parse_error",
            &detail.to_string(),
            HashMap::new(),
        ),
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum PolicyDecodeError {
    #[error(transparent)]
    Toml(#[from] toml::de::Error),
    #[error(transparent)]
    Shape(#[from] PolicyShapeError),
    #[error("{field} invalid regular expression: {source}")]
    Pattern { field: String, source: PatternError },
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum PolicyShapeError {
    #[error("{field} must be a table")]
    Table { field: String, found: NonTableValue },
    #[error("{field} must be an array")]
    RuleList { field: String },
    #[error("{field} must contain string patterns")]
    RulePattern { field: String },
}

#[derive(Debug)]
pub(crate) enum NonTableValue {
    DateTime,
    Other,
}

impl PolicyShapeError {
    fn expected_table(field: String, actual: &Value) -> Self {
        let found = if actual.is_datetime() {
            NonTableValue::DateTime
        } else {
            NonTableValue::Other
        };
        Self::Table { field, found }
    }

    fn legacy_rejects(&self) -> bool {
        // The legacy TOML reader represents dates as JS objects, which its
        // table check can accept. Don't issue a warning that would override it.
        !matches!(
            self,
            Self::Table {
                found: NonTableValue::DateTime,
                ..
            }
        )
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum PatternError {
    #[error(transparent)]
    Rust(#[from] regex::Error),
    #[error(transparent)]
    JavaScript(#[from] napi::Error),
    #[error(transparent)]
    EcmaScript(#[from] regress::Error),
}

#[derive(Clone, Copy)]
enum DecodeMode {
    Strict,
    Legacy,
}

fn decode(source: &str) -> Result<HashMap<String, PolicyPermission>, PolicyDecodeError> {
    decode_with_patterns(source, DecodeMode::Strict, |pattern| {
        Ok(Regex::new(pattern).map(|_| ())?)
    })
}

fn policy_table(
    value: &Value,
    mode: DecodeMode,
    field: impl FnOnce() -> String,
) -> Result<Cow<'_, Map<String, Value>>, PolicyShapeError> {
    if let Some(table) = value.as_table() {
        return Ok(Cow::Borrowed(table));
    }
    if matches!(mode, DecodeMode::Legacy) && value.is_datetime() {
        // The legacy decoder sees a Date object with no enumerable fields.
        return Ok(Cow::Owned(Map::new()));
    }
    Err(PolicyShapeError::expected_table(field(), value))
}

fn decode_with_patterns(
    source: &str,
    mode: DecodeMode,
    validate: impl Fn(&str) -> Result<(), PatternError>,
) -> Result<HashMap<String, PolicyPermission>, PolicyDecodeError> {
    let root: Value = toml::from_str(source)?;
    let Some(table) = root.get("permissions").and_then(Value::as_table) else {
        return Ok(HashMap::new());
    };
    table
        .iter()
        .map(|(tool, value)| {
            let permission = policy_table(value, mode, || format!("permissions.{tool}"))?;
            Ok((
                tool.clone(),
                PolicyPermission {
                    allow: rules(
                        permission.get("allow"),
                        &format!("permissions.{tool}.allow"),
                        mode,
                        &validate,
                    )?,
                    deny: rules(
                        permission.get("deny"),
                        &format!("permissions.{tool}.deny"),
                        mode,
                        &validate,
                    )?,
                },
            ))
        })
        .collect()
}

fn rules(
    value: Option<&Value>,
    field: &str,
    mode: DecodeMode,
    validate: &impl Fn(&str) -> Result<(), PatternError>,
) -> Result<Vec<HashMap<String, String>>, PolicyDecodeError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let array = value.as_array().ok_or_else(|| PolicyShapeError::RuleList {
        field: field.to_owned(),
    })?;
    array
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let table = policy_table(item, mode, || format!("{field}[{index}]"))?;
            table
                .iter()
                .map(|(path, value)| {
                    let pattern = value.as_str().filter(|_| !path.is_empty()).ok_or_else(|| {
                        PolicyShapeError::RulePattern {
                            field: format!("{field}[{index}]"),
                        }
                    })?;
                    validate(pattern).map_err(|source| PolicyDecodeError::Pattern {
                        field: format!("{field}[{index}]"),
                        source,
                    })?;
                    Ok((path.clone(), pattern.to_owned()))
                })
                .collect()
        })
        .collect()
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum WorkerPolicyError {
    #[error(transparent)]
    Invalid(#[from] PolicyDecodeError),
    #[error(transparent)]
    Host(#[from] napi::Error),
}

pub(crate) fn evaluate_in_worker(
    env: Env,
    source: &str,
    tool: &str,
    input: Unknown,
) -> Result<PermissionDecision, WorkerPolicyError> {
    let mut permissions = decode_with_patterns(source, DecodeMode::Legacy, |pattern| {
        crate::regress_worker::compile(pattern.encode_utf16())
            .map(|_| ())
            .map_err(PatternError::from)
    })?;
    let Some(rules) = scoped_rules(&mut permissions, tool) else {
        return Ok(PermissionDecision::Ask);
    };
    let arguments = LegacyInput::new(&env, input)?;
    Ok(decide_rules(rules, |rule| {
        arguments.matches_regress_rule(rule)
    })?)
}

pub fn evaluate_permission(request: PermissionEvaluationRequest) -> EvaluateResponse {
    let input: serde_json::Value = match serde_json::from_str(&request.input_json) {
        Ok(value) => value,
        Err(error) => {
            return evaluate_response(
                request.nonce,
                false,
                PermissionDecision::Ask,
                &format!("invalid input JSON: {error}"),
            );
        }
    };
    let permission = PolicyPermission {
        allow: request.allow,
        deny: request.deny,
    };
    let decision = match permission_decision(&permission, &input) {
        Ok(decision) => decision,
        Err(error) => {
            return evaluate_response(
                request.nonce,
                false,
                PermissionDecision::Ask,
                &format!("invalid native regex: {error}"),
            );
        }
    };
    evaluate_response_with_operation(
        NativeOperation::EvaluatePermission,
        request.nonce,
        true,
        decision,
        "evaluated permission rules",
    )
}

pub fn evaluate_orchestration(
    request: PermissionOrchestrationRequest,
) -> PermissionOrchestrationResponse {
    let input: serde_json::Value = match serde_json::from_str(&request.input_json) {
        Ok(value) => value,
        Err(error) => {
            return orchestration_response(
                request.nonce,
                false,
                permission_key_for_tool(&request.tool_name),
                PermissionDecision::Ask,
                &format!("invalid input JSON: {error}"),
            );
        }
    };
    let permissions: HashMap<String, PolicyPermission> =
        match serde_json::from_str(&request.permissions_json) {
            Ok(value) => value,
            Err(error) => {
                return orchestration_response(
                    request.nonce,
                    false,
                    permission_key_for_tool(&request.tool_name),
                    PermissionDecision::Ask,
                    &format!("invalid permissions JSON: {error}"),
                );
            }
        };
    let permission_key = permission_key_for_tool(&request.tool_name);
    let decision = match permissions.get(&permission_key) {
        Some(permission) => match permission_decision(permission, &input) {
            Ok(decision) => decision,
            Err(error) => {
                return orchestration_response(
                    request.nonce,
                    false,
                    permission_key,
                    PermissionDecision::Ask,
                    &format!("invalid native regex: {error}"),
                );
            }
        },
        None => PermissionDecision::Ask,
    };
    orchestration_response(
        request.nonce,
        true,
        permission_key,
        decision,
        "orchestrated permission decision",
    )
}

pub fn evaluate(request: EvaluateRequest) -> EvaluateResponse {
    let input: serde_json::Value = match serde_json::from_str(&request.input_json) {
        Ok(value) => value,
        Err(error) => {
            return evaluate_response(
                request.nonce,
                false,
                PermissionDecision::Ask,
                &format!("invalid input JSON: {error}"),
            );
        }
    };
    let permissions = match decode(&request.source) {
        Ok(value) => value,
        Err(error) => {
            return evaluate_response(
                request.nonce,
                false,
                PermissionDecision::Ask,
                &error.to_string(),
            );
        }
    };
    let Some(permission) = permissions.get(&request.tool) else {
        return evaluate_response(
            request.nonce,
            true,
            PermissionDecision::Ask,
            "no matching permission",
        );
    };
    match permission_decision(permission, &input) {
        Ok(PermissionDecision::Deny) => evaluate_response(
            request.nonce,
            true,
            PermissionDecision::Deny,
            "matched deny rule",
        ),
        Ok(PermissionDecision::Allow) => evaluate_response(
            request.nonce,
            true,
            PermissionDecision::Allow,
            "matched allow rule",
        ),
        Ok(PermissionDecision::Ask) => evaluate_response(
            request.nonce,
            true,
            PermissionDecision::Ask,
            "no matching allow rule",
        ),
        Err(error) => evaluate_response(
            request.nonce,
            false,
            PermissionDecision::Ask,
            &format!("invalid native regex: {error}"),
        ),
    }
}

pub(crate) fn decision_for_tool_path(
    tool: &str,
    source: &str,
    path: &str,
) -> Result<PermissionDecision, String> {
    let permissions = decode(source).map_err(|error| error.to_string())?;
    let Some(permission) = permissions.get(&permission_key_for_tool(tool)) else {
        return Ok(PermissionDecision::Ask);
    };
    permission_decision(permission, &serde_json::json!({ "path": path }))
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum ScopedPolicyError {
    #[error(transparent)]
    Decode(#[from] PolicyDecodeError),
    #[error("Could not evaluate scoped policy: {0}")]
    Evaluate(String),
    #[error(transparent)]
    Host(#[from] napi::Error),
    #[error("{0}")]
    InvalidEcmaPattern(String),
    #[error("A mixed-field rule requires legacy regex evaluation ordering")]
    AmbiguousRegexOrder,
}

impl ScopedPolicyError {
    pub(crate) fn into_configuration_diagnostic(self) -> Result<String, Self> {
        match self {
            Self::InvalidEcmaPattern(reason) => Ok(reason),
            Self::Decode(PolicyDecodeError::Shape(shape)) if shape.legacy_rejects() => {
                Ok(shape.to_string())
            }
            error => Err(error),
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum ArgumentPolicy<'a> {
    Read,
    Write,
    Bash,
    RegisteredTool(&'a str),
}

impl<'a> ArgumentPolicy<'a> {
    fn key(self) -> &'a str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Bash => "bash",
            Self::RegisteredTool(name) => name,
        }
    }
}

pub(crate) fn decision_for_arguments<'env>(
    env: Env,
    source: &str,
    input: &serde_json::Value,
    arguments: &impl JsValue<'env>,
    policy: ArgumentPolicy<'_>,
) -> Result<PermissionDecision, ScopedPolicyError> {
    decision_with_arguments(env, source, input, policy, || Ok(arguments.to_unknown()))
}

fn decision_with_arguments<'env>(
    env: Env,
    source: &str,
    input: &serde_json::Value,
    policy: ArgumentPolicy<'_>,
    arguments: impl FnOnce() -> napi::Result<Unknown<'env>>,
) -> Result<PermissionDecision, ScopedPolicyError> {
    let key = policy.key();
    let mut permissions = match decode(source) {
        Ok(mut permissions) => {
            return match scoped_rules(&mut permissions, key) {
                Some(permission) => {
                    permission_decision(permission, input).map_err(ScopedPolicyError::Evaluate)
                }
                None => Ok(PermissionDecision::Ask),
            };
        }
        Err(
            PolicyDecodeError::Pattern { .. }
            | PolicyDecodeError::Shape(PolicyShapeError::Table {
                found: NonTableValue::DateTime,
                ..
            }),
        ) => decode_legacy(&JsRegExp::from_env(&env)?, source)?,
        Err(error) => return Err(error.into()),
    };
    let Some(permission) = scoped_rules(&mut permissions, key) else {
        return Ok(PermissionDecision::Ask);
    };
    let require_shared_deny =
        match decide_rules(permission, |rule| compatibility_precheck(rule, input)) {
            Ok(decision) => return Ok(decision),
            Err(CompatibilityPrecheck::AmbiguousOrder)
                if rust_denies_or_uses_ecmascript(permission, input) =>
            {
                true
            }
            Err(CompatibilityPrecheck::AmbiguousOrder) => {
                return Err(ScopedPolicyError::AmbiguousRegexOrder);
            }
            Err(CompatibilityPrecheck::UseEcmaScript) => false,
        };
    let js = JsRegExp::from_env(&env)?;
    let arguments = LegacyInput::new(&env, arguments()?)?;
    let decision = decide_rules(permission, |rule| arguments.matches_rule(rule, &js))?;
    if require_shared_deny && decision != PermissionDecision::Deny {
        return Err(ScopedPolicyError::AmbiguousRegexOrder);
    }
    Ok(decision)
}

pub(crate) fn decision_for_scoped_write(
    env: Env,
    source: &str,
    path: &str,
) -> Result<PermissionDecision, ScopedPolicyError> {
    // An export uses only the canonical destination for write policy. Build
    // the JavaScript argument only if the existing regex fallback needs it.
    decision_with_arguments(
        env,
        source,
        &serde_json::json!({ "path": path }),
        ArgumentPolicy::Write,
        || {
            let mut arguments = Object::new(&env)?;
            arguments.set("path", path)?;
            Ok(arguments.to_unknown())
        },
    )
}

fn scoped_rules<'a>(
    permissions: &'a mut HashMap<String, PolicyPermission>,
    tool: &str,
) -> Option<&'a PolicyPermission> {
    let permission = permissions.get_mut(tool)?;
    for rule in permission.allow.iter_mut().chain(&mut permission.deny) {
        // The legacy decoder assigned validated strings to plain JS objects. That
        // setter ignores strings, so this key never became an enumerable rule field.
        rule.remove("__proto__");
    }
    Some(permission)
}

fn decode_legacy(
    js: &JsRegExp,
    source: &str,
) -> Result<HashMap<String, PolicyPermission>, ScopedPolicyError> {
    decode_with_patterns(source, DecodeMode::Legacy, |pattern| {
        Ok(js.validate(pattern)?)
    })
    .map_err(classify_compatibility_error)
}

fn classify_compatibility_error(error: PolicyDecodeError) -> ScopedPolicyError {
    if let PolicyDecodeError::Pattern {
        source: PatternError::JavaScript(source),
        ..
    } = &error
    {
        let reason = source
            .reason
            .strip_prefix("SyntaxError: ")
            .unwrap_or(&source.reason);
        // N-API exposes the Node exception's message, not its JavaScript class on WASM.
        // Keep other host errors out of the one-time policy warning flow.
        if reason.starts_with("Invalid regular expression:") {
            return ScopedPolicyError::InvalidEcmaPattern(reason.to_owned());
        }
    }
    error.into()
}

pub(crate) fn permission_key_for_tool(tool_name: &str) -> String {
    match tool_name {
        "read" | "ls" | "grep" | "find" => "read".into(),
        "write" | "edit" => "write".into(),
        _ => tool_name.into(),
    }
}

fn permission_decision(
    permission: &PolicyPermission,
    input: &serde_json::Value,
) -> Result<PermissionDecision, String> {
    decide_rules(permission, |rule| matches_rule(rule, input))
}

fn decide_rules<E>(
    permission: &PolicyPermission,
    matches: impl Fn(&HashMap<String, String>) -> Result<bool, E>,
) -> Result<PermissionDecision, E> {
    for (rules, decision) in [
        (&permission.deny, PermissionDecision::Deny),
        (&permission.allow, PermissionDecision::Allow),
    ] {
        for rule in rules {
            if matches(rule)? {
                return Ok(decision);
            }
        }
    }
    Ok(PermissionDecision::Ask)
}

enum CompatibilityPrecheck {
    UseEcmaScript,
    AmbiguousOrder,
}

fn compatibility_precheck(
    rule: &HashMap<String, String>,
    input: &serde_json::Value,
) -> Result<bool, CompatibilityPrecheck> {
    let mut nonmatching_field = false;
    let mut incompatible_pattern = false;
    for (field, pattern) in rule {
        let Some(value) = field_value(input, field) else {
            nonmatching_field = true;
            continue;
        };
        match Regex::new(pattern) {
            Ok(regex) => nonmatching_field |= !regex.is_match(&pattern_value(value)),
            Err(_) => incompatible_pattern = true,
        }
    }
    // A missing or nonmatching field can short-circuit before a regex error.
    // Only delegate if the legacy Rust evaluator's field order matters.
    match (nonmatching_field, incompatible_pattern) {
        (true, true) => Err(CompatibilityPrecheck::AmbiguousOrder),
        (false, true) => Err(CompatibilityPrecheck::UseEcmaScript),
        (true, false) => Ok(false),
        (false, false) => Ok(true),
    }
}

fn rust_denies_or_uses_ecmascript(
    permission: &PolicyPermission,
    input: &serde_json::Value,
) -> bool {
    // A mixed rule can only skip or restart the decision in ECMAScript. If
    // every such rule skips, check that Rust still cannot reach any allow.
    permission.deny.iter().any(|rule| {
        matches!(
            compatibility_precheck(rule, input),
            Ok(true) | Err(CompatibilityPrecheck::UseEcmaScript)
        )
    })
}

fn matches_rule(rule: &HashMap<String, String>, input: &serde_json::Value) -> Result<bool, String> {
    rule.iter().try_fold(true, |matched, (path, pattern)| {
        if !matched {
            return Ok(false);
        }
        let Some(value) = field_value(input, path) else {
            return Ok(false);
        };
        let regex = Regex::new(pattern).map_err(|error| error.to_string())?;
        Ok(regex.is_match(&pattern_value(value)))
    })
}

fn field_value<'a>(input: &'a serde_json::Value, path: &str) -> Option<&'a serde_json::Value> {
    path.split('.')
        .try_fold(input, |value, part| value.as_object()?.get(part))
}

fn pattern_value(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(value) => value.clone(),
        serde_json::Value::Null => "null".into(),
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Number(value) => value.to_string(),
        _ => value.to_string(),
    }
}

fn evaluate_response(
    nonce: String,
    ok: bool,
    decision: PermissionDecision,
    detail: &str,
) -> EvaluateResponse {
    evaluate_response_with_operation(NativeOperation::Evaluate, nonce, ok, decision, detail)
}

fn evaluate_response_with_operation(
    operation: NativeOperation,
    nonce: String,
    ok: bool,
    decision: PermissionDecision,
    detail: &str,
) -> EvaluateResponse {
    EvaluateResponse {
        version: crate::CONTRACT_VERSION,
        operation,
        nonce,
        ok,
        decision,
        detail: detail.into(),
    }
}

fn orchestration_response(
    nonce: String,
    ok: bool,
    permission_key: String,
    decision: PermissionDecision,
    detail: &str,
) -> PermissionOrchestrationResponse {
    PermissionOrchestrationResponse {
        version: crate::CONTRACT_VERSION,
        operation: NativeOperation::OrchestratePermission,
        ok,
        nonce,
        permission_key,
        decision,
        detail: detail.into(),
    }
}

fn response(
    nonce: String,
    ok: bool,
    reason: &str,
    detail: &str,
    permissions: HashMap<String, PolicyPermission>,
) -> PolicyResponse {
    PolicyResponse {
        version: crate::CONTRACT_VERSION,
        operation: NativeOperation::Policy,
        ok,
        nonce,
        reason: reason.into(),
        detail: detail.into(),
        permissions,
    }
}
