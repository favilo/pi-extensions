pub(crate) mod destination;

use crate::CONTRACT_VERSION;
use crate::contract::{NativeOperation, RuleSaveRequest, RuleSaveResponse};
use napi::Env;
use pi_api::NodeFileSystem;
use regex::Regex;
use serde_json::Value as JsonValue;
use thiserror::Error;
use toml::Value;
use toml::map::Map;

#[derive(Debug, Error)]
pub enum RuleSaveError {
    #[error("incompatible rule-save request")]
    Incompatible,
    #[error("native request nonce must be 1-256 characters")]
    Nonce,
    #[error("rule save is missing the tool")]
    Tool,
    #[error("rule save is missing a destination")]
    Destination,
    #[error(transparent)]
    Host(#[from] napi::Error),
    #[error("saved rule must be an object")]
    RuleShape,
    #[error("saved rule patterns must be strings")]
    RulePattern,
    #[error("saved rule keys must be non-empty")]
    RuleKey,
    #[error(transparent)]
    Regex(#[from] regex::Error),
    #[error(transparent)]
    Parse(#[from] toml::de::Error),
    #[error(transparent)]
    Serialize(#[from] toml::ser::Error),
    #[error("{key} must be a table")]
    Table { key: String },
    #[error("{key} must be an array")]
    Array { key: String },
}

enum PermissionTool {
    Read,
    Write,
    Bash,
    Custom(ToolName),
}

struct ToolName(String);

struct AllowRule(Map<String, Value>);

struct PermissionsFile(Value);

struct PreparedSave {
    tool: PermissionTool,
    rule: AllowRule,
    file: PermissionsFile,
}

pub(crate) fn save(
    request: RuleSaveRequest,
    env: Env,
    fs: &NodeFileSystem,
) -> Result<RuleSaveResponse, RuleSaveError> {
    if request.version != CONTRACT_VERSION || request.operation != "rule_save" {
        return Err(RuleSaveError::Incompatible);
    }
    if request.nonce.is_empty() || request.nonce.len() > 256 {
        return Err(RuleSaveError::Nonce);
    }
    persist(
        env,
        fs,
        &request.destination,
        &request.tool,
        &request.rule_json,
    )?;
    Ok(RuleSaveResponse {
        version: CONTRACT_VERSION,
        operation: NativeOperation::RuleSave,
        ok: true,
        nonce: request.nonce,
        allowed: true,
    })
}

pub(crate) fn persist(
    env: Env,
    fs: &NodeFileSystem,
    destination: &str,
    tool: &str,
    rule_json: &str,
) -> Result<(), RuleSaveError> {
    persist_rule(env, fs, destination, tool, AllowRule::parse(rule_json)?)
}

/// Persist a rule whose regexes were checked by a bound worker or constructed
/// as escaped literals by the native review. This still validates the shape.
pub(crate) fn persist_validated(
    env: Env,
    fs: &NodeFileSystem,
    destination: &str,
    tool: &str,
    rule_json: &str,
) -> Result<(), RuleSaveError> {
    persist_rule(env, fs, destination, tool, AllowRule::decode(rule_json)?)
}

pub(crate) fn validation_policy(rule_json: &str) -> Result<String, RuleSaveError> {
    apply(PreparedSave {
        tool: PermissionTool::Write,
        rule: AllowRule::decode(rule_json)?,
        file: PermissionsFile::parse("")?,
    })
}

fn persist_rule(
    env: Env,
    fs: &NodeFileSystem,
    destination: &str,
    tool: &str,
    rule: AllowRule,
) -> Result<(), RuleSaveError> {
    if destination.is_empty() {
        return Err(RuleSaveError::Destination);
    }
    let tool = PermissionTool::parse(tool)?;
    let source = fs
        .read_file_if_exists(&env, destination, "utf8")?
        .unwrap_or_default();
    let contents = apply(PreparedSave {
        tool,
        rule,
        file: PermissionsFile::parse(&source)?,
    })?;
    Ok(replace_file(env, fs, destination, &contents)?)
}

fn replace_file(
    env: Env,
    fs: &NodeFileSystem,
    destination: &str,
    contents: &str,
) -> napi::Result<()> {
    let parent = fs.dirname(&env, destination)?;
    fs.mkdir(&env, &parent, true)?;
    // Create the private temporary directory beside the destination so rename stays on one filesystem.
    let directory = fs.mkdtemp(&env, fs.join(&env, parent, ".pi-permission-save-")?)?;
    let replaced = (|| {
        let temporary = fs.join(&env, directory.clone(), "permissions.toml")?;
        fs.write_file(&env, &temporary, contents)?;
        fs.rename(&env, &temporary, destination)
    })();
    if let Err(error) = fs.rm(&env, &directory, true, true) {
        eprintln!(
            "Could not remove temporary permission directory: {}",
            error.reason
        );
    }
    replaced
}

fn apply(prepared: PreparedSave) -> Result<String, RuleSaveError> {
    let PreparedSave {
        tool,
        rule,
        mut file,
    } = prepared;
    file.insert(tool.key(), rule)?;
    file.to_toml()
}

impl PermissionTool {
    fn parse(value: &str) -> Result<Self, RuleSaveError> {
        match value {
            "" => Err(RuleSaveError::Tool),
            "read" => Ok(Self::Read),
            "write" => Ok(Self::Write),
            "bash" => Ok(Self::Bash),
            other => Ok(Self::Custom(ToolName(other.to_owned()))),
        }
    }

    fn key(&self) -> &str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Bash => "bash",
            Self::Custom(name) => &name.0,
        }
    }
}

impl AllowRule {
    fn parse(rule_json: &str) -> Result<Self, RuleSaveError> {
        let rule = Self::decode(rule_json)?;
        for pattern in rule.0.values().filter_map(Value::as_str) {
            Regex::new(pattern)?;
        }
        Ok(rule)
    }

    fn decode(rule_json: &str) -> Result<Self, RuleSaveError> {
        let JsonValue::Object(entries) = serde_json::from_str(rule_json)? else {
            return Err(RuleSaveError::RuleShape);
        };
        let mut rule = Map::new();
        for (key, value) in entries {
            let JsonValue::String(pattern) = value else {
                return Err(RuleSaveError::RulePattern);
            };
            if key.is_empty() {
                return Err(RuleSaveError::RuleKey);
            }
            rule.insert(key, Value::String(pattern));
        }
        Ok(Self(rule))
    }
}

impl PermissionsFile {
    fn parse(source: &str) -> Result<Self, RuleSaveError> {
        if source.trim().is_empty() {
            return Ok(Self(Value::Table(Map::new())));
        }
        let root: Value = toml::from_str(source)?;
        if root.is_table() {
            return Ok(Self(root));
        }
        Err(RuleSaveError::Table {
            key: "permissions file".into(),
        })
    }

    fn insert(&mut self, tool: &str, rule: AllowRule) -> Result<(), RuleSaveError> {
        let permissions = child_table(&mut self.0, "permissions")?;
        let tool_value = child_table(permissions, tool)?;
        ensure_array(tool_value, "deny")?;
        let allow = child_array(tool_value, "allow")?;
        if allow
            .iter()
            .any(|existing| existing.as_table() == Some(&rule.0))
        {
            return Ok(());
        }
        allow.push(Value::Table(rule.0));
        Ok(())
    }

    fn to_toml(&self) -> Result<String, RuleSaveError> {
        Ok(toml::to_string(&self.0)?)
    }
}

fn child_table<'a>(parent: &'a mut Value, key: &str) -> Result<&'a mut Value, RuleSaveError> {
    let table = parent.as_table_mut().ok_or_else(|| RuleSaveError::Table {
        key: key.to_owned(),
    })?;
    if !table.contains_key(key) {
        table.insert(key.to_owned(), Value::Table(Map::new()));
    }
    let child = table.get_mut(key).ok_or_else(|| RuleSaveError::Table {
        key: key.to_owned(),
    })?;
    if child.is_table() {
        return Ok(child);
    }
    Err(RuleSaveError::Table {
        key: key.to_owned(),
    })
}

fn ensure_array(parent: &mut Value, key: &str) -> Result<(), RuleSaveError> {
    child_array(parent, key).map(|_| ())
}

fn child_array<'a>(parent: &'a mut Value, key: &str) -> Result<&'a mut Vec<Value>, RuleSaveError> {
    let table = parent.as_table_mut().ok_or_else(|| RuleSaveError::Array {
        key: key.to_owned(),
    })?;
    if !table.contains_key(key) {
        table.insert(key.to_owned(), Value::Array(Vec::new()));
    }
    table
        .get_mut(key)
        .and_then(Value::as_array_mut)
        .ok_or_else(|| RuleSaveError::Array {
            key: key.to_owned(),
        })
}

impl From<serde_json::Error> for RuleSaveError {
    fn from(_: serde_json::Error) -> Self {
        Self::RuleShape
    }
}

#[cfg(test)]
mod tests {
    use super::{AllowRule, PermissionTool, PermissionsFile, PreparedSave, apply};

    #[test]
    fn patches_one_allow_rule_into_an_empty_permissions_table() {
        let contents = apply(PreparedSave {
            tool: PermissionTool::Read,
            rule: AllowRule::parse(r#"{"path":"^/work/notes\\.txt$"}"#).unwrap(),
            file: PermissionsFile::parse("[permissions]\n").unwrap(),
        })
        .unwrap();
        let parsed: toml::Value = toml::from_str(&contents).unwrap();
        let allow = &parsed["permissions"]["read"]["allow"];
        assert_eq!(allow.as_array().unwrap().len(), 1);
        assert_eq!(allow[0]["path"].as_str(), Some("^/work/notes\\.txt$"));
    }
}
