//! Rule data bound to an activated rich review, not supplied by its presenter.

use super::interaction::{RuleSaveIntent, RuleSaveOutcome};

pub(crate) enum RegisteredRule {
    Path {
        tool: &'static str,
        pattern: String,
    },
    Bash {
        pattern: String,
        subcommands: Vec<String>,
    },
    CustomEditOnly(String),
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
    pub(super) fn subcommand_count(&self) -> usize {
        match self {
            Self::Bash { subcommands, .. } => subcommands.len(),
            _ => 0,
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
            (Path { tool, pattern }, Review | Steering) => (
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
            (CustomEditOnly(tool), Edited) => {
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

fn valid_custom_edit(rule: &str) -> bool {
    let Ok(serde_json::Value::Object(entries)) = serde_json::from_str(rule) else {
        return false;
    };
    !entries.is_empty()
        && entries
            .values()
            .all(|pattern| pattern.as_str().is_some_and(|pattern| pattern != "(?!)"))
}
