//! Rule data bound to an activated rich review, not supplied by its presenter.

use super::interaction::{RuleSaveIntent, RuleSaveOutcome};
use super::rule_editor::RuleEditorBuffer;
use crate::rule_save::destination::PolicyScope;
use std::collections::HashMap;

pub(crate) enum RegisteredRule {
    Path {
        tool: &'static str,
        pattern: String,
        subject: String,
    },
    Bash {
        pattern: String,
        subcommands: Vec<String>,
        subject: String,
    },
    CustomEditOnly {
        tool: String,
        draft: HashMap<String, String>,
    },
    Disabled,
}

pub(super) struct RegisteredRuleSave {
    pub cwd: String,
    pub rule: RegisteredRule,
}

pub(super) struct SaveInput<'a> {
    pub cwd: &'a str,
    pub tool: &'a str,
    pub rule_json: Option<String>,
    pub subcommands: Option<&'a [String]>,
}

impl RegisteredRule {
    pub(super) fn editor_buffer(&self, scope: PolicyScope) -> Option<RuleEditorBuffer> {
        use RegisteredRule::{Bash, CustomEditOnly, Disabled, Path};
        let (tool, subject, rule, edit_only) = match self {
            Path {
                tool,
                pattern,
                subject,
            } => (
                *tool,
                subject.as_str(),
                serde_json::json!({"path": pattern}),
                false,
            ),
            Bash {
                pattern, subject, ..
            } => (
                "bash",
                subject.as_str(),
                serde_json::json!({"command": pattern}),
                false,
            ),
            CustomEditOnly { tool, draft } => (
                tool.as_str(),
                "filter calls to this tool",
                serde_json::json!(draft),
                true,
            ),
            Disabled => return None,
        };
        Some(RuleEditorBuffer::new(
            scope, tool, subject, &rule, edit_only,
        ))
    }

    pub(super) fn can_quick_save(&self) -> bool {
        matches!(self, Self::Path { .. } | Self::Bash { .. })
    }

    pub(super) fn can_edit(&self) -> bool {
        !matches!(self, Self::Disabled)
    }

    pub(super) fn subcommands(&self) -> &[String] {
        match self {
            Self::Bash { subcommands, .. } => subcommands,
            _ => &[],
        }
    }
}

impl RegisteredRuleSave {
    pub(super) fn input(
        &self,
        intent: RuleSaveIntent,
        edited: Option<String>,
    ) -> Result<SaveInput<'_>, RuleSaveOutcome> {
        use RegisteredRule::{Bash, CustomEditOnly, Path};
        use RuleSaveIntent::{Edited, Review, Steering, Subcommands};
        let (tool, rule_json, subcommands) = match (&self.rule, intent) {
            (Path { tool, pattern, .. }, Review | Steering) => (
                *tool,
                Some(serde_json::json!({"path": pattern}).to_string()),
                None,
            ),
            (Bash { pattern, .. }, Review | Steering) => (
                "bash",
                Some(serde_json::json!({"command": pattern}).to_string()),
                None,
            ),
            (Bash { subcommands, .. }, Subcommands) => ("bash", None, Some(subcommands.as_slice())),
            (Path { tool, .. }, Edited) => (*tool, edited, None),
            (Bash { .. }, Edited) => ("bash", edited, None),
            (CustomEditOnly { tool, .. }, Edited) => {
                let edited = edited.filter(|rule| valid_custom_edit(rule));
                (tool.as_str(), edited, None)
            }
            _ => return Err(RuleSaveOutcome::Inactive),
        };
        if rule_json.is_none() && subcommands.is_none() {
            return Err(RuleSaveOutcome::Failed);
        }
        Ok(SaveInput {
            cwd: &self.cwd,
            tool,
            rule_json,
            subcommands,
        })
    }
}

pub(super) fn valid_custom_edit(rule: &str) -> bool {
    let Ok(serde_json::Value::Object(entries)) = serde_json::from_str(rule) else {
        return false;
    };
    !entries.is_empty()
        && entries
            .values()
            .all(|pattern| pattern.as_str().is_some_and(|pattern| pattern != "(?!)"))
}
