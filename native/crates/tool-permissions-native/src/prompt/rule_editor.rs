//! Temporary rule documents for native permission reviews.

use super::rule_target::valid_custom_edit;
use crate::rule_save::destination::PolicyScope;
use napi::{Env, Result};
use pi_api::{JsRegExp, NodeFileSystem};
use serde_json::Value;

pub(super) struct RuleEditorBuffer {
    text: String,
    edit_only: bool,
}

impl RuleEditorBuffer {
    pub(super) fn new(
        scope: PolicyScope,
        tool: &str,
        subject: &str,
        rule: &Value,
        edit_only: bool,
    ) -> Self {
        let help = if edit_only {
            "# Replace each (?!) placeholder with a regex or delete that field.\n# Keep at least one field; an empty allow rule is not saved here."
        } else {
            "# An empty object allows every invocation of the tool."
        };
        let scope = match scope {
            PolicyScope::Project => "repo",
            PolicyScope::User => "user",
        };
        let examples = examples_for(tool, edit_only);
        let subject = subject.replace('\n', "\n# ");
        let text = format!(
            "# Edit the JSON rule below, save, and exit.\n# Fields use dot paths; values are JavaScript RegExp pattern strings.\n{help}\n{examples}\n# Scope: {scope}\n# Tool: {tool}\n# Subject: {subject}\n\n{rule}\n"
        );
        Self { text, edit_only }
    }
}

fn examples_for(tool: &str, edit_only: bool) -> &'static str {
    if edit_only {
        return r#"# Example: one exact value for an argument named query: {"query":"^example$"}"#;
    }
    match tool {
        "bash" => r#"# Example: one exact command: {"command":"^pwd$"}"#,
        _ => {
            r#"# Example: a parent folder and all files and folders beneath it:
# {"path":"^/path/to/parent(?:/|$)"}
# Example: one exact file (JSON requires two backslashes for a literal dot):
# {"path":"^/path/to/parent/notes\\.md$"}"#
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum RuleValidationMode {
    Compatibility,
    BoundedWorker,
}

pub(super) enum EditedRule {
    Rule(String),
    IncompleteDraft,
    None,
}

pub(super) struct RuleEditorFile {
    directory: String,
    pub path: String,
    edit_only: bool,
}

impl RuleEditorFile {
    pub(super) fn create(env: Env, fs: &NodeFileSystem, buffer: &RuleEditorBuffer) -> Result<Self> {
        let prefix = fs.join(&env, fs.tmpdir(&env)?, "pi-allow-pattern-")?;
        let directory = fs.mkdtemp(&env, prefix)?;
        let path = fs
            .join(&env, directory.clone(), "rule.txt")
            .and_then(|path| {
                fs.write_file(&env, &path, &buffer.text)?;
                Ok(path)
            });
        match path {
            Ok(path) => Ok(Self {
                directory,
                path,
                edit_only: buffer.edit_only,
            }),
            Err(error) => {
                let _ = fs.rm(&env, &directory, true, true);
                Err(error)
            }
        }
    }

    pub(super) fn read(
        &self,
        env: Env,
        fs: &NodeFileSystem,
        validation: RuleValidationMode,
    ) -> Result<EditedRule> {
        let source = fs.read_file(&env, &self.path, "utf8")?;
        let Some(line) = source
            .lines()
            .map(trim_editor_text)
            .find(|line| !line.is_empty() && !line.starts_with('#'))
        else {
            return Ok(EditedRule::None);
        };
        let Ok(Value::Object(rule)) = serde_json::from_str(line) else {
            return Ok(EditedRule::None);
        };
        if rule.values().any(|value| !value.is_string()) {
            return Ok(EditedRule::None);
        }
        if matches!(validation, RuleValidationMode::Compatibility) {
            let regex = JsRegExp::from_env(&env)?;
            if !rule
                .values()
                .filter_map(Value::as_str)
                .all(|pattern| regex.validate(pattern).is_ok())
            {
                return Ok(EditedRule::None);
            }
        }
        Ok(if self.edit_only && !valid_custom_edit(line) {
            EditedRule::IncompleteDraft
        } else {
            EditedRule::Rule(line.to_owned())
        })
    }

    pub(super) fn remove(&self, env: Env, fs: &NodeFileSystem) {
        let _ = fs.rm(&env, &self.directory, true, true);
    }
}

pub(super) fn trim_editor_text(text: &str) -> &str {
    // Preserve JavaScript String.trim semantics for the Pi editor adapter.
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

#[cfg(test)]
mod tests {
    use super::{PolicyScope, RuleEditorBuffer};

    #[test]
    fn folder_example_matches_descendants_without_matching_sibling_names() {
        let draft = serde_json::json!({"path": "^/actual/file$"});
        let buffer = RuleEditorBuffer::new(
            PolicyScope::User,
            "read",
            "/actual/file\nsecond line",
            &draft,
            false,
        );
        let value = buffer
            .text
            .lines()
            .filter_map(|line| line.strip_prefix("# "))
            .find_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .unwrap();
        let pattern = regex::Regex::new(value["path"].as_str().unwrap()).unwrap();
        assert!(pattern.is_match("/path/to/parent"));
        assert!(pattern.is_match("/path/to/parent/sub/file.txt"));
        assert!(!pattern.is_match("/path/to/parent-backup/file.txt"));
        let editable = buffer
            .text
            .lines()
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .collect::<Vec<_>>();
        assert_eq!(editable, [draft.to_string()]);
    }
}
