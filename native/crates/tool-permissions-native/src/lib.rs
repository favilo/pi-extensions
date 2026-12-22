mod audit;
mod contract;
mod execution;
mod interactive;
mod lifecycle_callbacks;
mod parser;
mod path_trust;
mod policy;
mod prompt;
mod registration;
mod regress_worker;
mod rule_save;
mod sample_callback;
mod tool_call;

pub use contract::{
    AuditWriteRequest, AuditWriteResponse, EvaluateRequest, EvaluateResponse, NativeOperation,
    NativeRegistrationRequest, NativeRegistrationResponse, ParseRequest, ParseResponse,
    ParsedSubcommand, PathTrustRequest, PathTrustResponse, PermissionDecision,
    PermissionEvaluationRequest, PermissionOrchestrationRequest, PermissionOrchestrationResponse,
    PolicyPermission, PolicyRequest, PolicyResponse, ProbeRequest, ProbeResponse,
    PromptQueueDecision, PromptQueueRequest, PromptQueueResolution, PromptQueueResponse,
    RuleSaveRequest, RuleSaveResponse, ToolExecutionDecision, ToolExecutionRequest,
    ToolExecutionResponse,
};
use napi::bindgen_prelude::{FnArgs, FunctionRef, Promise, PromiseRaw};
use napi::{Env, Error, Result};
use napi_derive::napi;
use pi_api::{NodeHost, NodePathHost};

/// Match a permission pattern inside the isolated worker.
///
/// # Errors
/// Returns `InvalidArg` if the regex pattern cannot be compiled.
#[napi]
pub fn match_permission_pattern_in_worker(
    #[expect(
        clippy::needless_pass_by_value,
        reason = "N-API decodes an owned UTF-16 buffer"
    )]
    pattern: napi::bindgen_prelude::Utf16String,
    #[expect(
        clippy::needless_pass_by_value,
        reason = "N-API decodes an owned UTF-16 buffer"
    )]
    subject: napi::bindgen_prelude::Utf16String,
) -> napi::Result<regress_worker::MatchOutcome> {
    regress_worker::match_pattern(&pattern, &subject)
        .map_err(|_| napi::Error::new(napi::Status::InvalidArg, "Invalid permission pattern"))
}

/// Evaluate a complete scoped policy in the isolated worker.
///
/// # Errors
/// Returns `InvalidArg` for invalid policy and a host error if arguments cannot be read.
#[napi]
pub fn evaluate_permission_policy_in_worker(
    env: Env,
    #[expect(
        clippy::needless_pass_by_value,
        reason = "N-API decodes an owned policy source"
    )]
    source: String,
    #[expect(
        clippy::needless_pass_by_value,
        reason = "N-API decodes an owned tool name"
    )]
    tool: String,
    input: napi::bindgen_prelude::Unknown,
) -> Result<PermissionDecision> {
    policy::evaluate_in_worker(env, &source, &tool, input).map_err(|error| match error {
        policy::WorkerPolicyError::Invalid(_) => {
            Error::new(napi::Status::InvalidArg, "Invalid permission policy")
        }
        policy::WorkerPolicyError::Host(error) => error,
    })
}

/// Evaluate ordered project and user policy snapshots within a single worker job.
///
/// # Errors
/// Returns a host error if the input cannot be evaluated or a scope index cannot be represented.
#[napi]
pub fn evaluate_scoped_policies_in_worker(
    env: Env,
    #[expect(
        clippy::needless_pass_by_value,
        reason = "N-API decodes owned policy sources"
    )]
    sources: Vec<regress_worker::PolicySource>,
    #[expect(
        clippy::needless_pass_by_value,
        reason = "N-API decodes an owned tool name"
    )]
    tool: String,
    inputs: Vec<napi::bindgen_prelude::Unknown>,
    #[expect(
        clippy::needless_pass_by_value,
        reason = "N-API decodes the callback by value"
    )]
    legacy_toml: napi::bindgen_prelude::Function<String, Option<String>>,
) -> Result<Vec<regress_worker::ScopedPolicyOutcome>> {
    inputs
        .into_iter()
        .map(|input| regress_worker::evaluate_scopes(env, &sources, &tool, input, &legacy_toml))
        .collect()
}

pub(crate) const CONTRACT_VERSION: i64 = 1;

#[napi_derive::module_init]
fn initialize_async_runtime() {
    napi_async_runtime::install(napi_async_runtime::RuntimeOptions::default())
        .expect("failed to install the async runtime");
}

fn validate_nonce(nonce: &str) -> Result<()> {
    if nonce.is_empty() || nonce.len() > 256 {
        return Err(Error::from_reason(
            "native request nonce must be 1-256 characters",
        ));
    }
    Ok(())
}

/// # Errors
/// The operation, contract version, or nonce is invalid.
#[napi]
pub fn probe(request: ProbeRequest) -> Result<ProbeResponse> {
    if request.version != CONTRACT_VERSION || request.operation != "health" {
        return Err(Error::from_reason("incompatible probe request"));
    }
    validate_nonce(&request.nonce)?;
    Ok(ProbeResponse {
        version: CONTRACT_VERSION,
        operation: NativeOperation::Health,
        ok: true,
        nonce: request.nonce,
    })
}

/// # Errors
/// The operation, contract version, or nonce is invalid. Shell syntax errors are reported in the response.
#[napi]
pub fn parse(request: ParseRequest) -> Result<ParseResponse> {
    if request.version != CONTRACT_VERSION || request.operation != "parse" {
        return Err(Error::from_reason("incompatible parse request"));
    }
    validate_nonce(&request.nonce)?;
    Ok(parser::parse(request))
}

/// # Errors
/// The operation, contract version, or nonce is invalid. Policy errors are reported in the response.
#[napi]
pub fn parse_policy(request: PolicyRequest) -> Result<PolicyResponse> {
    if request.version != CONTRACT_VERSION || request.operation != "policy" {
        return Err(Error::from_reason("incompatible policy request"));
    }
    validate_nonce(&request.nonce)?;
    Ok(policy::parse(request))
}

/// # Errors
/// The request is invalid, a host capability is missing, or Pi cannot register the callbacks.
#[napi]
pub fn register_tool_permissions_callbacks(
    env: Env,
    request: NativeRegistrationRequest,
    pi: pi_api::Pi,
    bridge: Option<napi::bindgen_prelude::Object>,
    node_host: napi::bindgen_prelude::Object,
) -> Result<NativeRegistrationResponse> {
    registration::register_callbacks(env, request, pi, bridge, node_host)
}

// Temporary read-only handoff to the TypeScript debug writer.
#[napi]
pub fn subagent_debug_log_path() -> Option<String> {
    lifecycle_callbacks::debug_log_path().map(str::to_owned)
}

/// # Errors
/// Pi cannot register shutdown, the tracer, or the sample command.
#[napi]
pub fn register_direct_callbacks(env: Env, pi: pi_api::Pi) -> Result<bool> {
    let scoped = pi_api::ScopedPi::new(&env, &pi)?;
    scoped.register_callback(sample_callback::Tracer::default())?;
    scoped.register_callback(sample_callback::SampleCommand)?;
    drop(pi);
    Ok(true)
}

/// # Errors
/// Pi cannot register shutdown or the tracer.
#[napi]
pub fn register_callback_tracer(env: Env, pi: pi_api::Pi) -> Result<bool> {
    pi_api::ScopedPi::new(&env, &pi)?.register_callback(sample_callback::Tracer::default())?;
    drop(pi);
    Ok(true)
}

/// # Errors
/// The operation, contract version, or nonce is invalid.
#[napi]
pub fn evaluate_permission_orchestration(
    request: PermissionOrchestrationRequest,
) -> Result<PermissionOrchestrationResponse> {
    if request.version != CONTRACT_VERSION || request.operation != "orchestrate_permission" {
        return Err(Error::from_reason(
            "incompatible permission orchestration request",
        ));
    }
    validate_nonce(&request.nonce)?;
    Ok(policy::evaluate_orchestration(request))
}

/// # Errors
/// The operation, contract version, or nonce is invalid.
#[napi]
pub fn evaluate_policy(request: EvaluateRequest) -> Result<EvaluateResponse> {
    if request.version != CONTRACT_VERSION || request.operation != "evaluate" {
        return Err(Error::from_reason("incompatible evaluation request"));
    }
    validate_nonce(&request.nonce)?;
    Ok(policy::evaluate(request))
}

/// # Errors
/// The operation, contract version, or nonce is invalid.
#[napi]
pub fn evaluate_permission(request: PermissionEvaluationRequest) -> Result<EvaluateResponse> {
    if request.version != CONTRACT_VERSION || request.operation != "evaluate_permission" {
        return Err(Error::from_reason(
            "incompatible permission evaluation request",
        ));
    }
    validate_nonce(&request.nonce)?;
    Ok(policy::evaluate_permission(request))
}

/// # Errors
/// The request is invalid, a host capability is missing, or a required path cannot be resolved.
#[napi]
pub fn evaluate_path_trust(
    env: Env,
    request: PathTrustRequest,
    node_host: napi::bindgen_prelude::Object,
) -> Result<PathTrustResponse> {
    let node = NodeHost::from_host(&node_host)?;
    path_trust::evaluate(request, &NodePathHost::new(&env, node.file_system()))
        .map_err(Error::from_reason)
}

/// # Errors
/// The host capabilities or audit request are invalid. A storage failure is reported in the response.
#[napi]
pub fn write_audit(
    env: Env,
    request: AuditWriteRequest,
    node_host: napi::bindgen_prelude::Object,
) -> Result<AuditWriteResponse> {
    let node = NodeHost::from_host(&node_host)?;
    audit::write(request, |request, line| {
        audit::storage::append(env, &node, &request.home_dir, &request.now, line).is_ok()
    })
    .map_err(|error| Error::from_reason(error.to_string()))
}

/// # Errors
/// The request or host is invalid, or policy cannot be read, updated, or persisted.
#[napi]
pub fn save_rule(
    env: Env,
    request: RuleSaveRequest,
    node_host: napi::bindgen_prelude::Object,
) -> Result<RuleSaveResponse> {
    let node = NodeHost::from_host(&node_host)?;
    rule_save::save(request, env, node.file_system())
        .map_err(|error| Error::from_reason(error.to_string()))
}

/// # Errors
/// The request is invalid or the prompt cannot enter the queue. Presentation failures settle as denials.
#[napi(ts_return_type = "Promise<PromptQueueResponse>")]
pub fn decide_prompt(
    env: &Env,
    request: PromptQueueRequest,
    present: FunctionRef<String, Promise<PromptQueueResolution>>,
) -> Result<napi::bindgen_prelude::Object<'_>> {
    let callback = present.borrow_back(env)?;
    // The prompt queue takes its own reference when it accepts the callback.
    drop(present);
    prompt::decide(env, request, &callback)
}

/// Present a confirmation using Pi's host UI and accept only a boolean approval.
///
/// # Errors
/// Pi cannot invoke the confirmation or attach the settlement handler.
#[napi]
pub fn confirm_permission(
    ui: napi::bindgen_prelude::Object,
    title: String,
    body: String,
    options: napi::bindgen_prelude::Object,
) -> Result<PromiseRaw<'static, PromptQueueDecision>> {
    interactive::confirm(ui, title, body, options)
}

/// Await a JavaScript promise through the configured runtime.
///
/// # Errors
/// Returns an error if the JavaScript promise rejects.
#[napi]
pub async fn trace_async_promise(promise: Promise<String>) -> Result<String> {
    promise.await
}

/// # Errors
/// The tool request is invalid or the execution callback cannot be invoked.
#[napi]
pub fn execute_tool(
    env: Env,
    request: ToolExecutionRequest,
    execute: FunctionRef<FnArgs<(String, String)>, PromiseRaw<'static, String>>,
) -> Result<PromiseRaw<'static, ToolExecutionResponse>> {
    let callback = execute.borrow_back(&env)?;
    // The live handle is invoked synchronously; only its returned promise outlives this call.
    drop(execute);
    execution::execute(env, request, &callback)
}

#[cfg(test)]
mod tests {
    use super::{
        EvaluateRequest, ParseRequest, PermissionOrchestrationRequest, PolicyRequest, ProbeRequest,
        evaluate_permission_orchestration, evaluate_policy, parse, parse_policy, probe,
    };

    #[test]
    fn tool_execution_source_stays_a_host_callback() {
        let source = include_str!("execution.rs");
        assert!(!source.contains("std::process"));
        assert!(!source.contains("std::net"));
        assert!(!source.contains("FunctionRef"));
        assert!(!source.contains("mem::transmute"));
    }

    #[test]
    fn probe_returns_a_distinct_typed_response() {
        let response = probe(ProbeRequest {
            version: 1,
            operation: "health".into(),
            nonce: "native".into(),
        })
        .unwrap();
        assert!(response.ok);
        assert_eq!(response.nonce, "native");
    }

    #[test]
    fn parser_fixture_shape_is_readable_with_toml() {
        let fixture: toml::Value = toml::from_str("[[cases]]\ncommand = 'jj status'\n").unwrap();
        assert!(fixture.get("cases").is_some());
    }

    #[test]
    fn parses_policy_toml_rules() {
        let response = parse_policy(PolicyRequest {
            version: 1,
            operation: "policy".into(),
            nonce: "n".into(),
            source: "[permissions.read]\nallow = [{ path = '^/tmp' }]\ndeny = []\n".into(),
        })
        .unwrap();
        assert!(response.ok);
        assert_eq!(response.permissions["read"].allow[0]["path"], "^/tmp");
    }

    #[test]
    fn rejects_invalid_policy_regex() {
        let response = parse_policy(PolicyRequest {
            version: 1,
            operation: "policy".into(),
            nonce: "n".into(),
            source: "[permissions.read]\nallow = [{ path = '[' }]\n".into(),
        })
        .unwrap();
        assert!(!response.ok);
        assert_eq!(response.reason, "parse_error");
    }

    #[test]
    fn evaluates_policy_with_deny_precedence() {
        let response = evaluate_policy(EvaluateRequest {
            version: 1,
            operation: "evaluate".into(),
            nonce: "n".into(),
            source: "[permissions.bash]\nallow = [{}]\ndeny = [{ command = '^rm' }]\n".into(),
            tool: "bash".into(),
            input_json: "{\"command\":\"rm -rf /\"}".into(),
        })
        .unwrap();
        assert!(response.ok);
        assert!(matches!(response.decision, super::PermissionDecision::Deny));
    }

    #[test]
    fn asks_when_no_rule_matches() {
        let response = evaluate_policy(EvaluateRequest {
            version: 1,
            operation: "evaluate".into(),
            nonce: "n".into(),
            source: "[permissions.bash]\nallow = []\ndeny = []\n".into(),
            tool: "bash".into(),
            input_json: "{\"command\":\"jj status\"}".into(),
        })
        .unwrap();
        assert!(matches!(response.decision, super::PermissionDecision::Ask));
    }

    #[test]
    fn orchestrates_permission_key_mapping_and_decisions() {
        let response = evaluate_permission_orchestration(PermissionOrchestrationRequest {
            version: 1,
            operation: "orchestrate_permission".into(),
            nonce: "n".into(),
            tool_name: "grep".into(),
            permissions_json:
                r#"{"read":{"allow":[{"path":"^/workspace"}],"deny":[{"path":"secret"}]}}"#.into(),
            input_json: r#"{"path":"/workspace/secret.txt"}"#.into(),
        })
        .unwrap();
        assert!(response.ok);
        assert_eq!(response.permission_key, "read");
        assert!(matches!(response.decision, super::PermissionDecision::Deny));
    }

    #[test]
    fn permission_evaluation_returns_not_ok_for_invalid_native_regex() {
        let response = super::evaluate_permission(super::PermissionEvaluationRequest {
            version: 1,
            operation: "evaluate_permission".into(),
            nonce: "n".into(),
            allow: vec![std::collections::HashMap::new()],
            deny: vec![std::collections::HashMap::from([(
                "command".into(),
                "(?<=rm) -rf".into(),
            )])],
            input_json: "{\"command\":\"rm -rf /\"}".into(),
        })
        .unwrap();
        assert!(!response.ok);
        assert!(matches!(response.decision, super::PermissionDecision::Ask));
    }

    #[test]
    fn parses_compound_commands() {
        let response = parse(ParseRequest {
            version: 1,
            operation: "parse".into(),
            nonce: "n".into(),
            command: "jj status && jj diff --stat".into(),
        })
        .unwrap();
        assert!(response.ok);
        assert_eq!(response.subcommands.len(), 2);
    }
}
