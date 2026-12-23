use super::presenter::SubscribeCancellation;
use super::renderer::PromptRenderModel;
use super::rule_editor::RuleEditorBuffer;
use super::rule_target::{RegisteredRule, RegisteredRuleSave, SaveInput};
use super::rule_validation::{BoundRuleWorker, ValidatedEditedRule};
use crate::PromptQueueDecision;
use crate::rule_save::destination::{PolicyScope, TargetError};
use crate::{policy, rule_save};
use napi::bindgen_prelude::{FnArgs, Function, FunctionRef, Object, PromiseRaw, Unknown};
use napi::{Env, JsString};
use napi_derive::napi;
use parking_lot::Mutex;
use pi_api::{NodeHost, ProjectConfig};
use std::borrow::Borrow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

#[napi(string_enum = "snake_case")]
pub enum SteeringNavigation {
    Tab,
    Escape,
    Input,
}

#[napi(string_enum = "snake_case")]
#[derive(Clone, Copy)]
pub enum SteeringEditorMode {
    Plain,
    VimInsert,
    VimNormal,
}

#[napi(string_enum = "snake_case")]
#[derive(PartialEq)]
pub enum SteeringAction {
    Allow,
    Deny,
    SaveUser,
    SaveProject,
}

#[napi(object)]
pub struct SteeringSubmission {
    pub action: SteeringAction,
    pub message: Option<String>,
}

#[napi(object)]
pub struct PromptRenderHints {
    pub navigation: String,
    pub approval: String,
    pub steering: Option<String>,
}

#[napi(string_enum = "snake_case")]
#[derive(Clone, Copy)]
pub enum RuleSaveIntent {
    Review,
    Steering,
    Edited,
    Subcommands,
}

#[napi(string_enum = "snake_case")]
pub enum RuleSaveOutcome {
    Inactive,
    Failed,
    Untrusted,
    NoSelection,
    AllowCurrent,
    SavedForFuture,
}

#[napi(object)]
pub struct PromptRuleSaveRequest {
    pub cwd: Option<String>,
    pub scope: PolicyScope,
    pub tool: Option<String>,
    pub rule_json: Option<String>,
    pub subcommands: Option<Vec<String>>,
}

#[napi(object)]
pub struct PromptRuleSaveResult {
    pub outcome: RuleSaveOutcome,
    pub destination: Option<String>,
    pub count: u32,
}

/// Owns the review mode and settlement gate for one visible prompt.
#[napi]
#[derive(Clone, Default)]
pub struct PromptInteraction {
    state: Arc<PromptState>,
    rule_worker: Option<BoundRuleWorker>,
}

pub(super) enum EditedSave {
    Compatibility(String),
    Validated(ValidatedEditedRule),
}

#[derive(Clone, Copy)]
enum RuleStorage {
    Compatibility,
    NativeValidated,
}

#[derive(Clone)]
pub(crate) struct PreviewReview(Weak<PromptState>);

impl PreviewReview {
    pub(crate) fn is_open(&self) -> bool {
        self.0
            .upgrade()
            .is_some_and(|state| !state.settled.load(Ordering::Relaxed))
    }

    pub(crate) fn summary(&self, line_count: u32) -> Option<String> {
        let state = self.0.upgrade()?;
        if state.settled.load(Ordering::Relaxed) {
            return None;
        }
        Some(if state.preview_collapsed.load(Ordering::Relaxed) {
            format!("{line_count} lines — Ctrl+O to expand")
        } else {
            String::new()
        })
    }
}

impl PromptInteraction {
    pub(crate) fn for_review(cwd: String, rule: RegisteredRule) -> Self {
        Self::with_subcommands(
            rule.subcommands().len(),
            Some(RegisteredRuleSave { cwd, rule }),
        )
    }

    fn with_subcommands(count: usize, prepared: Option<RegisteredRuleSave>) -> Self {
        Self {
            state: Arc::new(PromptState {
                registered_rule: prepared,
                subcommands: Mutex::new(SubcommandSelection {
                    open: false,
                    selected: vec![true; count],
                }),
                ..PromptState::default()
            }),
            rule_worker: None,
        }
    }

    pub(crate) fn with_rule_worker(mut self, worker: BoundRuleWorker) -> Self {
        self.rule_worker = Some(worker);
        self
    }

    pub(super) fn rule_worker(&self) -> Option<&BoundRuleWorker> {
        self.rule_worker.as_ref()
    }

    pub(crate) fn preview_review(&self) -> PreviewReview {
        PreviewReview(Arc::downgrade(&self.state))
    }

    pub(super) fn registered_rule(&self) -> Option<&RegisteredRule> {
        self.state
            .registered_rule
            .as_ref()
            .map(|prepared| &prepared.rule)
    }

    pub(super) fn rule_editor_buffer(&self, scope: PolicyScope) -> Option<RuleEditorBuffer> {
        self.state
            .registered_rule
            .as_ref()?
            .rule
            .editor_buffer(scope)
    }

    pub(crate) fn has_saved_approval(&self) -> bool {
        self.state.saved_approval.lock().is_some()
    }

    pub(super) fn has_saved_approval_in(&self, scope: PolicyScope) -> bool {
        self.state
            .saved_approval
            .lock()
            .as_ref()
            .is_some_and(|saved| saved.scope == scope)
    }

    pub(crate) fn take_saved_approval(&self) -> Option<SavedApproval> {
        self.state.saved_approval.lock().take()
    }

    /// Claim the only settlement, whether it comes from a key or an abort.
    pub(crate) fn take_settlement(&self) -> bool {
        // No other data is published by this flag; only one caller can claim it.
        !self.state.settled.swap(true, Ordering::Relaxed)
    }
}

pub(crate) struct SavedApproval {
    pub pattern: String,
    pub scope: PolicyScope,
}

#[derive(Default)]
struct PromptState {
    settled: AtomicBool,
    steering: AtomicBool,
    preview_collapsed: AtomicBool,
    rule_editor_open: AtomicBool,
    subcommands: Mutex<SubcommandSelection>,
    registered_rule: Option<RegisteredRuleSave>,
    saved_approval: Mutex<Option<SavedApproval>>,
}

#[derive(Default)]
struct SubcommandSelection {
    open: bool,
    selected: Vec<bool>,
}

#[napi]
impl PromptInteraction {
    #[napi(constructor)]
    pub fn new(subcommand_count: u32) -> Self {
        Self::with_subcommands(subcommand_count as usize, None)
    }

    /// Claim the terminal for one rule editor while this prompt is in review.
    #[napi]
    pub fn begin_rule_edit(&self) -> bool {
        self.is_open()
            && !self.is_steering()
            && !self.subcommands_open()
            && self
                .state
                .rule_editor_open
                .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
    }

    #[napi]
    pub fn end_rule_edit(&self) {
        self.state.rule_editor_open.store(false, Ordering::Relaxed);
    }

    /// Persist only rules approved by this live review mode.
    #[napi]
    pub fn persist_rule(
        &self,
        env: Env,
        intent: RuleSaveIntent,
        request: PromptRuleSaveRequest,
        node_host: Object,
        project_config: Object,
    ) -> PromptRuleSaveResult {
        if self.rule_worker.is_some() {
            return PromptRuleSaveResult {
                outcome: RuleSaveOutcome::Inactive,
                destination: None,
                count: 0,
            };
        }
        self.persist_rule_with(env, intent, request, RuleStorage::Compatibility, || {
            let host = NodeHost::from_host(&node_host).map_err(|_| RuleSaveOutcome::Failed)?;
            let project =
                ProjectConfig::from_host(&project_config).map_err(|_| RuleSaveOutcome::Failed)?;
            Ok((host, project))
        })
    }

    pub(super) fn persist_registered_rule(
        &self,
        env: Env,
        intent: RuleSaveIntent,
        scope: PolicyScope,
        edited: Option<EditedSave>,
        host: &NodeHost,
        project: &ProjectConfig,
    ) -> PromptRuleSaveResult {
        let (rule_json, storage) = match (self.rule_worker.is_some(), edited) {
            (true, Some(EditedSave::Validated(rule)))
                if matches!(intent, RuleSaveIntent::Edited) =>
            {
                (Some(rule.into_json()), RuleStorage::NativeValidated)
            }
            (true, None) if !matches!(intent, RuleSaveIntent::Edited) => {
                // Rust constructs these patterns by escaping literal paths and commands.
                (None, RuleStorage::NativeValidated)
            }
            (false, Some(EditedSave::Compatibility(rule))) => {
                (Some(rule), RuleStorage::Compatibility)
            }
            (false, None) => (None, RuleStorage::Compatibility),
            _ => {
                return PromptRuleSaveResult {
                    outcome: RuleSaveOutcome::Failed,
                    destination: None,
                    count: 0,
                };
            }
        };
        self.persist_rule_with(
            env,
            intent,
            PromptRuleSaveRequest {
                cwd: None,
                tool: None,
                scope,
                rule_json,
                subcommands: None,
            },
            storage,
            || Ok((host, project)),
        )
    }

    fn persist_rule_with<H: Borrow<NodeHost>, P: Borrow<ProjectConfig>>(
        &self,
        env: Env,
        intent: RuleSaveIntent,
        request: PromptRuleSaveRequest,
        storage: RuleStorage,
        load_hosts: impl FnOnce() -> Result<(H, P), RuleSaveOutcome>,
    ) -> PromptRuleSaveResult {
        use RuleSaveOutcome::{Failed, Inactive, NoSelection, Untrusted};
        let mut destination = None;
        let mut count = 0;
        let mut saved_pattern = None;
        if matches!(intent, RuleSaveIntent::Subcommands)
            && self.is_open()
            && self.subcommands_open()
            && self.selected_subcommand_indices().is_empty()
        {
            return PromptRuleSaveResult {
                outcome: NoSelection,
                destination,
                count,
            };
        }
        let outcome = self.complete_rule_save(intent, || {
            let input = if let Some(registered) = &self.state.registered_rule {
                registered.input(intent, request.rule_json)?
            } else {
                SaveInput {
                    cwd: request.cwd.as_deref().ok_or(Failed)?,
                    tool: match intent {
                        RuleSaveIntent::Subcommands => "bash",
                        _ => request.tool.as_deref().ok_or(Failed)?,
                    },
                    rule_json: request.rule_json,
                    subcommands: request.subcommands.as_deref(),
                }
            };
            let (host, project) = load_hosts()?;
            let fs = host.borrow().file_system();
            let path = request
                .scope
                .resolve(env, fs, project.borrow(), input.cwd)
                .map_err(|error| match error {
                    TargetError::Untrusted => Untrusted,
                    TargetError::Host(_) => Failed,
                })?;
            destination = Some(path.clone());
            let rules = self
                .rules_to_persist(intent, input.rule_json, input.subcommands)
                .ok_or(Failed)?;
            let tool = policy::permission_key_for_tool(input.tool);
            for rule in rules {
                if !self.can_save_rule(intent) {
                    return Err(Inactive);
                }
                let write = match storage {
                    RuleStorage::Compatibility => rule_save::persist,
                    RuleStorage::NativeValidated => rule_save::persist_validated,
                };
                write(env, fs, &path, &tool, &rule).map_err(|_| Failed)?;
                count += 1;
                saved_pattern = Some(rule);
            }
            Ok(())
        });
        if matches!(outcome, RuleSaveOutcome::AllowCurrent)
            && self.state.registered_rule.is_some()
            && let Some(pattern) = saved_pattern
        {
            *self.state.saved_approval.lock() = Some(SavedApproval {
                pattern,
                scope: request.scope,
            });
        }
        PromptRuleSaveResult {
            outcome,
            destination,
            count,
        }
    }

    fn rules_to_persist(
        &self,
        intent: RuleSaveIntent,
        rule: Option<String>,
        subcommands: Option<&[String]>,
    ) -> Option<Vec<String>> {
        if !matches!(intent, RuleSaveIntent::Subcommands) {
            return rule.map(|rule| vec![rule]);
        }
        let subcommands = subcommands?;
        self.selected_subcommand_indices()
            .into_iter()
            .map(|index| {
                let command = subcommands.get(index as usize)?;
                Some(serde_json::json!({"command": exact_subcommand_pattern(command)}).to_string())
            })
            .collect()
    }

    fn complete_rule_save(
        &self,
        intent: RuleSaveIntent,
        persist: impl FnOnce() -> Result<(), RuleSaveOutcome>,
    ) -> RuleSaveOutcome {
        if !self.can_save_rule(intent) {
            return RuleSaveOutcome::Inactive;
        }
        if let Err(outcome) = persist() {
            return outcome;
        }
        // Host operations may dispatch shutdown or cancellation before they return.
        if !self.can_save_rule(intent) {
            return RuleSaveOutcome::Inactive;
        }
        if matches!(intent, RuleSaveIntent::Subcommands) {
            self.close_subcommands();
            RuleSaveOutcome::SavedForFuture
        } else {
            RuleSaveOutcome::AllowCurrent
        }
    }

    fn can_save_rule(&self, intent: RuleSaveIntent) -> bool {
        if !self.is_open() {
            return false;
        }
        match intent {
            RuleSaveIntent::Review => !self.is_steering() && !self.subcommands_open(),
            RuleSaveIntent::Steering => self.is_steering() && !self.subcommands_open(),
            RuleSaveIntent::Edited => self.state.rule_editor_open.load(Ordering::Relaxed),
            RuleSaveIntent::Subcommands => {
                let selection = self.state.subcommands.lock();
                selection.open && selection.selected.iter().any(|&selected| selected)
            }
        }
    }

    /// Attach a parent-side prompt to the session that owns Pi’s preview renderer.
    #[napi]
    pub fn track_preview_in_session(
        &self,
        session_id: JsString,
        tool_call_id: JsString,
    ) -> napi::Result<Option<u32>> {
        let session_id = session_id.into_utf8()?;
        let tool_call_id = tool_call_id.into_utf8()?;
        let Some(previews) =
            crate::interactive::preview::SessionPreviews::for_session(session_id.as_str()?)
        else {
            return Ok(None);
        };
        Ok(previews.track(tool_call_id.as_str()?, self))
    }

    #[napi]
    pub fn toggle_preview(&self) {
        if self.is_open() {
            self.state
                .preview_collapsed
                .fetch_xor(true, Ordering::Relaxed);
        }
    }

    #[napi]
    pub fn subcommands_open(&self) -> bool {
        self.state.subcommands.lock().open
    }

    #[napi]
    pub fn open_subcommands(&self) -> bool {
        let mut selection = self.state.subcommands.lock();
        if !self.is_open() || self.is_steering() || selection.selected.is_empty() {
            return false;
        }
        selection.open = true;
        true
    }

    #[napi]
    pub fn close_subcommands(&self) {
        self.state.subcommands.lock().open = false;
    }

    #[napi]
    pub fn select_subcommand(&self, input: JsString) -> napi::Result<bool> {
        Ok(self.select_subcommand_text(input.into_utf8()?.as_str()?))
    }

    pub(super) fn select_subcommand_text(&self, input: &str) -> bool {
        let mut selection = self.state.subcommands.lock();
        if !self.is_open() || !selection.open {
            return false;
        }
        if matches!(input, "a" | "A") {
            selection.selected.fill(true);
            return true;
        }
        let Some(index) = parse_selection_index(input) else {
            return false;
        };
        let Some(selected) = selection.selected.get_mut(index) else {
            return false;
        };
        *selected = !*selected;
        true
    }

    #[napi]
    pub fn selected_subcommand_indices(&self) -> Vec<u32> {
        self.state
            .subcommands
            .lock()
            .selected
            .iter()
            .enumerate()
            .filter(|(_, selected)| **selected)
            .filter_map(|(index, _)| u32::try_from(index).ok())
            .collect()
    }

    #[napi]
    pub fn is_open(&self) -> bool {
        !self.state.settled.load(Ordering::Relaxed)
    }

    #[napi]
    pub fn is_steering(&self) -> bool {
        self.state.steering.load(Ordering::Relaxed)
    }

    /// Returns whether Pi should forward the keystroke to the active editor.
    #[napi]
    pub fn navigate_steering(&self, key: SteeringNavigation, mode: SteeringEditorMode) -> bool {
        use SteeringEditorMode::{Plain, VimInsert, VimNormal};
        use SteeringNavigation::{Escape, Tab};
        if !self.is_open() {
            return false;
        }
        let next = match (self.is_steering(), key, mode) {
            (false, Tab, _) => true,
            (true, Escape, Plain) | (true, Tab, VimNormal) => false,
            (true, Escape, VimNormal) | (false, _, _) => return false,
            (true, Escape, VimInsert) | (true, _, _) => return true,
        };
        self.state.steering.store(next, Ordering::Relaxed);
        false
    }

    #[napi]
    pub fn present_custom(
        &self,
        env: Env,
        ui: Object,
        setup: FunctionRef<
            FnArgs<(
                Unknown<'static>,
                Unknown<'static>,
                Unknown<'static>,
                Unknown<'static>,
            )>,
            Object<'static>,
        >,
        cancelled: FunctionRef<(), bool>,
        subscribe: Option<SubscribeCancellation>,
    ) -> napi::Result<PromiseRaw<'static, Unknown<'static>>> {
        super::presenter::present(env, self.clone(), ui, setup, cancelled, subscribe)
    }

    #[napi]
    pub fn create_input_handler<'env>(
        &self,
        env: &'env napi::Env,
        host: napi::bindgen_prelude::Object,
    ) -> napi::Result<Function<'env, String, ()>> {
        super::input::create(env, self.clone(), &host)
    }

    #[napi]
    pub fn create_renderer<'env>(
        &self,
        env: &'env napi::Env,
        model: PromptRenderModel,
        host: napi::bindgen_prelude::Object,
    ) -> napi::Result<Function<'env, u32, Vec<String>>> {
        super::renderer::create(env, self.clone(), model, &host)
    }

    /// Describe visible shortcuts; Pi supplies terminal styling and editor widgets.
    pub fn render_hints(
        &self,
        editor: SteeringEditorMode,
        can_save: bool,
        has_message: bool,
    ) -> PromptRenderHints {
        if !self.is_steering() {
            let mut approval = String::from("Ctrl+Y allow once");
            if can_save {
                approval.push_str(" • Ctrl+A allow+save project • Ctrl+Shift+A allow+save user • Ctrl+E edit repo rule • Ctrl+Shift+E edit user rule");
                if !self.state.subcommands.lock().selected.is_empty() {
                    approval.push_str(" • Ctrl+S subcommands");
                }
            }
            return PromptRenderHints {
                navigation: "Tab steering • Ctrl+D deny".to_owned(),
                approval,
                steering: None,
            };
        }
        let navigation = match editor {
            SteeringEditorMode::Plain => "Esc exit steering • Ctrl+D deny+steer",
            SteeringEditorMode::VimInsert => "Esc normal mode • Ctrl+D deny+steer",
            SteeringEditorMode::VimNormal => {
                "Tab exit steering • i/A insert mode • hjkl navigate • Ctrl+D deny+steer"
            }
        };
        let mut approval = String::from("Ctrl+Y allow once+steer");
        if can_save {
            approval.push_str(" • Ctrl+A project-save+steer • Ctrl+Shift+A user-save+steer");
        }
        let steering = if has_message {
            "choose allow or deny"
        } else if matches!(editor, SteeringEditorMode::Plain) {
            "type a message; Esc returns"
        } else {
            "type a message"
        };
        PromptRenderHints {
            navigation: navigation.to_owned(),
            approval,
            steering: Some(steering.to_owned()),
        }
    }

    /// Resolve a steering submission without performing any host-side effects.
    #[napi]
    pub fn steering_submission(
        &self,
        action: SteeringAction,
        message: String,
    ) -> Option<SteeringSubmission> {
        if !self.is_open() || !self.is_steering() {
            return None;
        }
        let message = (!message.is_empty()).then_some(message);
        if message.is_none() && action != SteeringAction::Deny {
            return None;
        }
        Some(SteeringSubmission { action, message })
    }

    /// Pi interprets terminal key encodings; Rust selects the review action.
    #[napi]
    pub fn review_decision(&self, approve: bool, deny: bool) -> Option<PromptQueueDecision> {
        if !self.is_open() {
            return None;
        }
        if approve {
            Some(PromptQueueDecision::Allow)
        } else if deny {
            Some(PromptQueueDecision::Deny)
        } else {
            None
        }
    }
}

fn parse_selection_index(input: &str) -> Option<usize> {
    if !input.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    input.parse::<usize>().ok()?.checked_sub(1)
}

fn exact_subcommand_pattern(command: &str) -> String {
    let mut pattern = String::from("^");
    for character in command.chars() {
        if ".*+?^${}()|[]\\".contains(character) {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('$');
    pattern
}

#[cfg(test)]
mod tests {
    use super::{
        PromptInteraction, PromptQueueDecision, RuleSaveIntent, RuleSaveOutcome, SteeringAction,
        SteeringEditorMode, SteeringNavigation,
    };

    #[test]
    fn saved_subcommands_leave_current_review_pending() {
        let prompt = PromptInteraction::new(1);
        assert!(prompt.open_subcommands());
        assert!(matches!(
            prompt.complete_rule_save(RuleSaveIntent::Subcommands, || Err(RuleSaveOutcome::Failed)),
            RuleSaveOutcome::Failed
        ));
        assert!(prompt.subcommands_open());
        assert!(matches!(
            prompt.complete_rule_save(RuleSaveIntent::Subcommands, || Ok(())),
            RuleSaveOutcome::SavedForFuture
        ));
        assert!(!prompt.subcommands_open());
        assert!(prompt.is_open());
    }

    #[test]
    fn settlement_during_host_save_cannot_allow_current_request() {
        let prompt = PromptInteraction::new(0);
        assert!(matches!(
            prompt.complete_rule_save(RuleSaveIntent::Review, || {
                assert!(prompt.take_settlement());
                Ok(())
            }),
            RuleSaveOutcome::Inactive
        ));
        assert!(matches!(
            prompt.complete_rule_save(RuleSaveIntent::Review, || panic!(
                "must not persist after settlement"
            )),
            RuleSaveOutcome::Inactive
        ));
    }

    #[test]
    fn rule_editor_can_retry_after_exit_but_cannot_overlap_or_reopen_after_settlement() {
        let prompt = PromptInteraction::new(1);
        assert!(prompt.begin_rule_edit());
        assert!(!prompt.begin_rule_edit());
        prompt.end_rule_edit();
        assert!(prompt.open_subcommands());
        assert!(!prompt.begin_rule_edit());
        prompt.close_subcommands();
        assert!(prompt.begin_rule_edit());
        assert!(prompt.take_settlement());
        prompt.end_rule_edit();
        assert!(!prompt.begin_rule_edit());
    }

    #[test]
    fn subcommand_selection_preserves_order_and_survives_return_to_review() {
        assert!(!PromptInteraction::new(0).open_subcommands());
        let prompt = PromptInteraction::new(3);
        assert!(prompt.open_subcommands());
        assert!(!prompt.select_subcommand_text("0"));
        assert!(!prompt.select_subcommand_text("4"));
        assert!(prompt.select_subcommand_text("2"));
        prompt.close_subcommands();
        assert!(!prompt.select_subcommand_text("1"));
        assert!(prompt.open_subcommands());
        assert_eq!(prompt.selected_subcommand_indices(), [0, 2]);
        assert!(prompt.select_subcommand_text("A"));
        assert_eq!(prompt.selected_subcommand_indices(), [0, 1, 2]);
        assert!(prompt.take_settlement());
        assert!(!prompt.select_subcommand_text("3"));
    }

    #[test]
    fn steering_requires_text_for_approval_and_rule_saves_but_not_denial() {
        use SteeringAction::{Allow, Deny, SaveProject, SaveUser};
        let prompt = PromptInteraction::new(0);
        assert!(
            prompt
                .steering_submission(Deny, "note".to_owned())
                .is_none()
        );
        prompt.navigate_steering(SteeringNavigation::Tab, SteeringEditorMode::Plain);
        for action in [Allow, SaveUser, SaveProject] {
            assert!(prompt.steering_submission(action, String::new()).is_none());
        }
        let denial = prompt.steering_submission(Deny, String::new()).unwrap();
        assert!(denial.message.is_none());
        let saved = prompt
            .steering_submission(SaveUser, "note".to_owned())
            .unwrap();
        assert!(matches!(saved.action, SaveUser));
        assert_eq!(saved.message.as_deref(), Some("note"));
        prompt.take_settlement();
        assert!(
            prompt
                .steering_submission(Allow, "note".to_owned())
                .is_none()
        );
    }

    #[test]
    fn vim_escape_reaches_insert_mode_only_and_normal_tab_exits_steering() {
        use SteeringEditorMode::{VimInsert, VimNormal};
        use SteeringNavigation::{Escape, Tab};

        let prompt = PromptInteraction::new(0);
        assert!(!prompt.navigate_steering(Tab, VimInsert));
        assert!(prompt.is_steering());
        assert!(prompt.navigate_steering(Escape, VimInsert));
        assert!(!prompt.navigate_steering(Escape, VimNormal));
        assert!(prompt.is_steering());
        assert!(!prompt.navigate_steering(Tab, VimNormal));
        assert!(!prompt.is_steering());
    }

    #[test]
    fn review_actions_are_available_only_before_settlement() {
        let prompt = PromptInteraction::new(0);
        assert!(matches!(
            prompt.review_decision(true, false),
            Some(PromptQueueDecision::Allow)
        ));
        assert!(matches!(
            prompt.review_decision(false, true),
            Some(PromptQueueDecision::Deny)
        ));
        assert!(prompt.review_decision(false, false).is_none());
        assert!(prompt.take_settlement());
        assert!(!prompt.take_settlement());
        assert!(prompt.review_decision(true, false).is_none());
    }
}
