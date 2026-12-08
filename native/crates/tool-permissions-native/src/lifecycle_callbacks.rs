use napi::Result;
use napi::bindgen_prelude::{JsObjectValue, Object};
use pi_api::{NodeHost, Ui};
use std::sync::OnceLock;

// Shared with the legacy TypeScript writer until debug logging moves to Rust.
static DEBUG_LOG_PATH: OnceLock<String> = OnceLock::new();

pub(crate) fn debug_log_path() -> Option<&'static str> {
    DEBUG_LOG_PATH.get().map(String::as_str)
}

fn initialize_debug_log_path(env: napi::Env, node: &NodeHost) -> Result<&'static str> {
    if let Some(path) = debug_log_path() {
        return Ok(path);
    }
    let fs = node.file_system();
    let prefix = fs.join(&env, fs.tmpdir(&env)?, "pi-subagent-debug-")?;
    let path = fs.join(&env, fs.mkdtemp(&env, prefix)?, "events.jsonl")?;
    Ok(DEBUG_LOG_PATH.get_or_init(|| path).as_str())
}

pub(crate) fn notify_session_start(
    env: napi::Env,
    session_context: &Object,
    node: &NodeHost,
) -> Result<()> {
    let yolo_mode_enabled = yolo_mode_enabled(node, env)?;
    if yolo_mode_enabled {
        audit_yolo_activation(env, session_context, node)?;
    }
    let Some(ui) = Ui::from_session(session_context)? else {
        return Ok(());
    };
    ui.notify(&env, "Rust native registration active.", "info")?;
    if yolo_mode_enabled {
        ui.notify(
            &env,
            "YOLO permission mode active via environment variable.",
            "warning",
        )?;
    }
    if debug_logging_enabled(node, env)? {
        let log_path = initialize_debug_log_path(env, node)?;
        ui.notify(&env, &format!("Subagent debug log: {log_path}"), "info")?;
    }
    Ok(())
}

fn audit_yolo_activation(env: napi::Env, session_context: &Object, node: &NodeHost) -> Result<()> {
    let cwd: String = session_context.get_named_property("cwd")?;
    let now = node.time().now_iso(env)?;
    let line = serde_json::json!({
        "time": now,
        "tool": "permissions",
        "decision": "yolo_mode_activated",
        "cwd": cwd,
    })
    .to_string();
    let home = node.environment().homedir(env)?;
    match crate::audit::storage::append(env, node, &home, &now, &line) {
        // Startup warns on write failure but does not require a readable audit store.
        Ok(()) | Err(crate::audit::storage::AuditStorageError::Write(_)) => Ok(()),
        Err(error) => Err(napi::Error::from_reason(error.to_string())),
    }
}

pub(crate) fn yolo_mode_enabled(node: &NodeHost, env: napi::Env) -> Result<bool> {
    for name in ["PI_YOLO_MODE", "PI_PERMISSION_YOLO"] {
        if let Some(value) = node.environment().get(env, name)? {
            let value = value.trim().to_ascii_lowercase();
            if matches!(value.as_str(), "1" | "true" | "yes") {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn debug_logging_enabled(node: &NodeHost, env: napi::Env) -> Result<bool> {
    Ok(node.environment().get(env, "PI_SUBAGENT_DEBUG")?.as_deref() == Some("1"))
}
