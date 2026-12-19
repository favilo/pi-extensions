//! Classifies registered tool calls before dispatching authorization.

use super::review::ReviewTool;
use napi::bindgen_prelude::{JsObjectValue, Object, Unknown};
use napi::{JsValue, Result, ValueType};

#[derive(Clone, Copy)]
pub(crate) enum AuthorizationRoute {
    InvalidTool,
    ResultLookup,
    ResultExport,
    ReadPath(ReviewTool),
    WritePath,
    EditPath,
    Bash,
    Custom,
    SubagentAuthorization,
}

impl AuthorizationRoute {
    pub(crate) fn classify(event: &Object) -> Result<Self> {
        let Ok(name) = event.get_named_property::<String>("toolName") else {
            return Ok(Self::InvalidTool);
        };
        match name.as_str() {
            "" => Ok(Self::InvalidTool),
            "read" => Ok(Self::ReadPath(ReviewTool::Read)),
            "grep" => Ok(Self::ReadPath(ReviewTool::Grep)),
            "find" => Ok(Self::ReadPath(ReviewTool::Find)),
            "ls" => Ok(Self::ReadPath(ReviewTool::Ls)),
            "write" => Ok(Self::WritePath),
            "edit" => Ok(Self::EditPath),
            "bash" => Ok(Self::Bash),
            "subagent_result" => Ok(if requests_file_export(event)? {
                Self::ResultExport
            } else {
                Self::ResultLookup
            }),
            "subagent" | "subagent-tool-request" => Ok(Self::SubagentAuthorization),
            _ => Ok(Self::Custom),
        }
    }
}

fn requests_file_export(event: &Object) -> Result<bool> {
    let input: Unknown = event.get_named_property("input")?;
    if matches!(input.get_type()?, ValueType::Null | ValueType::Undefined) {
        return Ok(false);
    }
    let input = input.coerce_to_object()?;
    let export: Unknown = input.get_named_property("full_context")?;
    // An empty string still requests export and must go through write authorization.
    Ok(export.get_type()? == ValueType::String)
}
