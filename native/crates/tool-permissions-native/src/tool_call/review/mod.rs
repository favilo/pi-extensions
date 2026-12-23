//! Builds reviews for canonical paths, Bash commands, and policy diagnostics.

mod rpc;
mod tui;

pub(crate) use rpc::RpcReview;
pub(crate) use tui::{TuiPresenter, TuiReview};

use super::{ToolCallId, ToolDecision};
use crate::{contract::PathTrustResponse, prompt::CancellationCause};
use napi::bindgen_prelude::{Object, Unknown};
use napi::{Env, JsValue, Result, ValueType};
use napi_derive::napi;
use pi_api::{NodeHost, ScopedPi};

const MISSING_REVIEW_SESSION: &str = "Permission prompt session identity is unavailable.";

pub(crate) struct DestinationReview {
    pub tool_call_id: String,
    pub cwd: String,
    pub path: String,
    pub title: String,
    pub sticky_header: Option<String>,
    pub tool_name: Option<ReviewTool>,
    pub body: String,
    pub preview_text: Option<String>,
    pub suggested_pattern: String,
}

pub(crate) struct BashReview {
    pub tool_call_id: String,
    pub cwd: String,
    pub command: String,
    pub title: String,
    pub body: String,
    pub suggested_pattern: String,
    pub subcommands: Vec<String>,
}

impl BashReview {
    pub(super) fn prepare(
        event: &Object,
        cwd: String,
        command: String,
        input: &serde_json::Value,
        subcommands: Vec<String>,
    ) -> Result<Option<Self>> {
        let Some(tool_call_id) = review_id(event)? else {
            return Ok(None);
        };
        let prefix = reason_prefix(input);
        let body = format!("{prefix}pi wants to run this shell command.\n\n{command}");
        Ok(Some(Self {
            tool_call_id: tool_call_id.into_string(),
            cwd,
            suggested_pattern: exact_pattern(&command),
            command,
            title: "Allow bash command?".into(),
            body,
            subcommands,
        }))
    }

    pub(super) fn into_review(self, context: &Object, tui_available: bool) -> Result<ToolDecision> {
        Ok(
            match ReviewPresentation::for_context(context, tui_available)? {
                ReviewPresentation::Confirmation(session_id) => {
                    RpcReview::prepare_bash(session_id, self)
                        .map_or(ToolDecision::Delegate, ToolDecision::Rpc)
                }
                ReviewPresentation::Unavailable(reason) => reason.deny(),
                ReviewPresentation::Tui => ToolDecision::Tui(TuiReview::Bash(self)),
                ReviewPresentation::Delegate => ToolDecision::Delegate,
            },
        )
    }
}

pub(crate) struct CustomReview {
    pub tool_call_id: String,
    pub cwd: String,
    pub custom_tool: String,
    pub title: String,
    pub body: String,
    pub rule_draft: Option<std::collections::HashMap<String, String>>,
}

impl CustomReview {
    pub(super) fn into_review(self, context: &Object, tui_available: bool) -> Result<ToolDecision> {
        Ok(
            match ReviewPresentation::for_context(context, tui_available)? {
                ReviewPresentation::Confirmation(session_id) => {
                    RpcReview::prepare_custom(session_id, self)
                        .map_or(ToolDecision::Delegate, ToolDecision::Rpc)
                }
                ReviewPresentation::Unavailable(reason) => reason.deny(),
                ReviewPresentation::Tui => ToolDecision::Tui(TuiReview::Custom(self)),
                ReviewPresentation::Delegate => ToolDecision::Delegate,
            },
        )
    }
}

enum ReviewedTarget {
    Path { path: String, tool: ReviewTool },
    Command(String),
    Custom { name: String, allow_rule_save: bool },
}

impl ReviewedTarget {
    fn tool(&self) -> &str {
        match self {
            Self::Path { tool, .. } => tool.name(),
            Self::Command(_) => "bash",
            Self::Custom { name, .. } => name,
        }
    }

    fn denial(&self) -> String {
        match self {
            Self::Path { tool, .. } => tool.denial(),
            Self::Command(_) => "User denied bash command.".into(),
            Self::Custom { name, .. } => format!("User denied {name}."),
        }
    }

    fn cancellation(&self) -> String {
        cancelled_review(self.tool())
    }

    fn allows_rule_save(&self) -> bool {
        !matches!(
            self,
            Self::Custom {
                allow_rule_save: false,
                ..
            }
        )
    }

    fn audit_record(&self, cwd: &str, decision: &str) -> serde_json::Value {
        let mut line = serde_json::json!({"tool": self.tool(), "cwd": cwd, "decision": decision});
        let (field, value) = match self {
            Self::Path { path, .. } => ("path", path),
            Self::Command(command) => ("command", command),
            Self::Custom { .. } => return line,
        };
        line[field] = value.as_str().into();
        line
    }
}

fn cancelled_review(tool: &str) -> String {
    format!("Permission review for {tool} was cancelled.")
}

#[napi(string_enum = "snake_case")]
#[derive(Clone, Copy)]
pub enum ReviewTool {
    Read,
    Grep,
    Find,
    Ls,
    Write,
    Edit,
}

impl ReviewTool {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Grep => "grep",
            Self::Find => "find",
            Self::Ls => "ls",
            Self::Write => "write",
            Self::Edit => "edit",
        }
    }

    pub(super) fn denial(self) -> String {
        match self {
            Self::Write | Self::Edit => format!("User denied {}.", self.name()),
            path_tool => format!("User denied external {} path.", path_tool.name()),
        }
    }
}

impl DestinationReview {
    pub(super) fn prepare_export(
        event: &Object,
        input: &Object,
        cwd: &str,
        path: &str,
        requested: &str,
    ) -> Result<Option<Self>> {
        let Some(tool_call_id) = review_id(event)? else {
            return Ok(None);
        };
        let child = input
            .get::<String>("id")
            .ok()
            .flatten()
            .unwrap_or_else(|| "unknown".into());
        let overwrite = input
            .get::<Unknown>("overwrite")?
            .is_some_and(|value| value.coerce_to_bool().unwrap_or(false));
        let display = if requested.is_empty() {
            path
        } else {
            requested
        };
        Ok(Some(Self {
            tool_call_id: tool_call_id.into_string(),
            cwd: cwd.into(),
            path: path.into(),
            title: "Export subagent result?".into(),
            sticky_header: Some(format!("Path: {display}")),
            tool_name: None,
            preview_text: None,
            body: format!(
                "Export full versioned child context to a local file.\n\nChild ID: {child}\nTarget: {path}\nOverwrite: {overwrite}"
            ),
            suggested_pattern: exact_pattern(path),
        }))
    }

    pub(super) fn prepare_read(
        event: &Object,
        cwd: &str,
        target: &PathTrustResponse,
        user_policy: &str,
        tool: ReviewTool,
    ) -> Result<Option<Self>> {
        let Some(tool_call_id) = review_id(event)? else {
            return Ok(None);
        };
        let project = &target.cwd;
        let path = &target.path;
        let tool_name = tool.name();
        Ok(Some(Self {
            tool_call_id: tool_call_id.into_string(),
            cwd: cwd.into(),
            path: path.clone(),
            title: format!("Allow external {tool_name} path?"),
            sticky_header: None,
            tool_name: Some(tool),
            preview_text: None,
            body: format!(
                "pi wants to use {tool_name} on a path outside the project directory.\n\nProject: {project}\nPath: {path}\n\nRules are stored under permissions.read in {user_policy}."
            ),
            suggested_pattern: exact_pattern(path),
        }))
    }

    pub(super) fn prepare_mutation(
        event: &Object,
        cwd: &str,
        path: &str,
        display: &str,
        input: &serde_json::Value,
        preview: String,
        tool: ReviewTool,
    ) -> Result<Option<Self>> {
        let Some(tool_call_id) = review_id(event)? else {
            return Ok(None);
        };
        let (title, sticky_header) = if matches!(tool, ReviewTool::Edit) {
            (format!("Allow edit to {display}?"), None)
        } else {
            (
                format!("Allow write to {path}?"),
                Some(format!("Path: {display}")),
            )
        };
        let prefix = reason_prefix(input);
        Ok(Some(Self {
            tool_call_id: tool_call_id.into_string(),
            cwd: cwd.into(),
            path: path.into(),
            title,
            sticky_header,
            tool_name: Some(tool),
            body: format!("{prefix}{preview}"),
            preview_text: Some(preview),
            suggested_pattern: exact_pattern(path),
        }))
    }

    pub(super) fn into_review(self, context: &Object, tui_available: bool) -> Result<ToolDecision> {
        match ReviewPresentation::for_context(context, tui_available)? {
            ReviewPresentation::Confirmation(session_id) => {
                Ok(RpcReview::prepare(session_id, self)
                    .map_or(ToolDecision::Delegate, ToolDecision::Rpc))
            }
            ReviewPresentation::Unavailable(reason) => Ok(reason.deny()),
            ReviewPresentation::Tui => Ok(ToolDecision::Tui(TuiReview::Destination(self))),
            ReviewPresentation::Delegate => Ok(ToolDecision::Delegate),
        }
    }
}

enum ReviewPresentation {
    Confirmation(String),
    Unavailable(ReviewUnavailable),
    Tui,
    Delegate,
}

#[derive(Debug, thiserror::Error)]
enum ReviewUnavailable {
    #[error("{}", MISSING_REVIEW_SESSION)]
    Session,
    #[error("Permission confirmation is unavailable.")]
    Confirmation,
    #[error("Permission review UI is unavailable.")]
    Tui,
}

impl ReviewUnavailable {
    fn deny(&self) -> ToolDecision {
        ToolDecision::Deny(self.to_string().into())
    }
}

impl ReviewPresentation {
    fn for_context(context: &Object, tui_available: bool) -> Result<Self> {
        let mode = context.get::<String>("mode")?;
        match mode.as_deref() {
            Some("rpc") => Ok(Self::confirmation(context)),
            Some("tui") => Self::tui(context, tui_available),
            // Outside TUI/RPC the compatibility presenter only uses ui.confirm.
            _ => Self::plain_confirmation(context),
        }
    }

    fn confirmation(context: &Object) -> Self {
        ScopedPi::session_id(context).map_or(
            Self::Unavailable(ReviewUnavailable::Session),
            Self::Confirmation,
        )
    }

    fn tui(context: &Object, tui_available: bool) -> Result<Self> {
        let unavailable = Self::Unavailable(ReviewUnavailable::Tui);
        let Some(ui) = context.get::<Object>("ui")? else {
            return Ok(unavailable);
        };
        if let Some(custom) = ui.get::<Unknown>("custom")? {
            if custom.get_type()? == ValueType::Function {
                return Ok(if tui_available {
                    Self::Tui
                } else {
                    Self::Delegate
                });
            }
            // A truthy custom capability selects the rich UI in TypeScript.
            // If it is malformed, do not downgrade to a different review.
            if custom.coerce_to_bool().unwrap_or(true) {
                return Ok(unavailable);
            }
        }
        if Self::has_confirmation(&ui)? {
            return Ok(Self::confirmation(context));
        }
        Ok(unavailable)
    }

    fn plain_confirmation(context: &Object) -> Result<Self> {
        if let Some(ui) = context.get::<Object>("ui")?
            && Self::has_confirmation(&ui)?
        {
            return Ok(Self::confirmation(context));
        }
        Ok(Self::Unavailable(ReviewUnavailable::Confirmation))
    }

    fn has_confirmation(ui: &Object) -> Result<bool> {
        Ok(match ui.get::<Unknown>("confirm")? {
            Some(confirm) => confirm.get_type()? == ValueType::Function,
            None => false,
        })
    }
}

pub(super) fn review_id(event: &Object) -> Result<Option<ToolCallId>> {
    Ok(event
        .get::<String>("toolCallId")?
        .and_then(|id| ToolCallId::parse(&id).ok()))
}

#[derive(Clone, Copy)]
pub(super) enum WarningKind {
    ScopedPolicy,
    ReadPath(ReviewTool),
}

#[derive(Clone, Copy)]
pub(super) enum WarningOutcome {
    AllowOnce,
    Deny,
    Cancel(CancellationCause),
}

pub(crate) struct PolicyWarning {
    pub cwd: String,
    pub path: String,
    pub diagnostic: String,
    pub(super) kind: WarningKind,
}

impl PolicyWarning {
    pub(super) fn for_path(
        cwd: String,
        path: String,
        diagnostic: String,
        tool: ReviewTool,
    ) -> Self {
        Self {
            cwd,
            path,
            diagnostic,
            kind: WarningKind::ReadPath(tool),
        }
    }

    pub(super) fn tool_name(&self) -> Option<&'static str> {
        match self.kind {
            WarningKind::ScopedPolicy => None,
            WarningKind::ReadPath(tool) => Some(tool.name()),
        }
    }

    pub(super) fn title(&self) -> &'static str {
        match self.kind {
            WarningKind::ScopedPolicy => "Permission policy warning",
            WarningKind::ReadPath(_) => "Permission file needs attention",
        }
    }

    pub(super) fn body(&self) -> String {
        let mut body = format!("{}\n\nPath: {}", self.diagnostic, self.path);
        if matches!(self.kind, WarningKind::ReadPath(_)) {
            body.push_str(
                "\n\nAllow this call once so the file can be fixed. This does not save a rule.",
            );
        }
        body
    }

    pub(super) fn into_review(
        self,
        event: &Object,
        context: &Object,
        tui_available: bool,
    ) -> Result<ToolDecision> {
        if context.get::<bool>("hasUI")? != Some(true) {
            return Ok(ToolDecision::Delegate);
        }
        match ReviewPresentation::for_context(context, tui_available)? {
            ReviewPresentation::Confirmation(session_id) => {
                Ok(RpcReview::prepare_policy_warning(session_id, event, self)?
                    .map_or(ToolDecision::Delegate, ToolDecision::Rpc))
            }
            ReviewPresentation::Unavailable(reason) => Ok(reason.deny()),
            ReviewPresentation::Tui => Ok(review_id(event)?.map_or(ToolDecision::Delegate, |id| {
                ToolDecision::Tui(TuiReview::Policy { id, warning: self })
            })),
            ReviewPresentation::Delegate => Ok(ToolDecision::Delegate),
        }
    }

    pub(super) fn settle(
        &self,
        env: Env,
        node: &NodeHost,
        outcome: WarningOutcome,
        steering: Option<&str>,
    ) -> Option<String> {
        let (tool, decision, denial) = match (self.kind, outcome) {
            (WarningKind::ScopedPolicy, WarningOutcome::AllowOnce) => {
                ("permissions", "allow_once_policy_warning", None)
            }
            (WarningKind::ScopedPolicy, WarningOutcome::Cancel(_)) => (
                "permissions",
                "cancel",
                Some(
                    "Permission policy warning was cancelled. The policy could not be read.".into(),
                ),
            ),
            (WarningKind::ScopedPolicy, WarningOutcome::Deny) => (
                "permissions",
                "deny_policy_error",
                Some(
                    "Tool call blocked because the permission policy could not be read.".to_owned(),
                ),
            ),
            (WarningKind::ReadPath(tool), WarningOutcome::AllowOnce) => {
                (tool.name(), "allow_once", None)
            }
            (WarningKind::ReadPath(tool), WarningOutcome::Deny) => (
                tool.name(),
                "deny",
                Some(format!("User denied {}.", tool.name())),
            ),
            (WarningKind::ReadPath(tool), WarningOutcome::Cancel(_)) => {
                (tool.name(), "cancel", Some(cancelled_review(tool.name())))
            }
        };
        let mut line = serde_json::json!({
            "tool": tool, "decision": decision, "cwd": self.cwd, "path": self.path,
        });
        let denial = match (self.kind, outcome) {
            (_, WarningOutcome::Cancel(cause)) => {
                line["reason"] = cause.audit_reason().into();
                denial
            }
            (WarningKind::ScopedPolicy, _) => {
                if let Some(reason) = &denial {
                    line["reason"] = reason.as_str().into();
                }
                denial
            }
            (WarningKind::ReadPath(_), _) => {
                if let Some(steering) = steering {
                    line["steering"] = steering.into();
                }
                denial.map(|reason| match steering.filter(|text| !text.is_empty()) {
                    Some(steering) => format!("{reason} (reason: {steering})"),
                    None => reason,
                })
            }
        };
        crate::audit::storage::append_permission_record(env, node, line);
        denial
    }
}

fn reason_prefix(input: &serde_json::Value) -> String {
    input
        .get("reason")
        .and_then(serde_json::Value::as_str)
        .map(|reason| reason.trim_matches(ecma_whitespace))
        .filter(|reason| !reason.is_empty())
        .map_or_else(String::new, |reason| format!("Reason: {reason}\n\n"))
}

fn ecma_whitespace(character: char) -> bool {
    matches!(character,
        '\t'..='\r' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

fn exact_pattern(path: &str) -> String {
    let mut pattern = String::from("^");
    for character in path.chars() {
        // Escape the shared ECMAScript/Rust metacharacters, not Rust-only extended mode syntax.
        if ".*+?^${}()|[]\\".contains(character) {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('$');
    pattern
}
