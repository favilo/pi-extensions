use napi::bindgen_prelude::{
    FnArgs, Function, FunctionRef, JsObjectValue, Object, PromiseRaw, Unknown,
};
use napi::{Env, JsValue, Result};
use napi_derive::napi;
use pi_api::{NodeHost, ProjectConfig, ToolExpansion};
use std::rc::Rc;

use super::interaction::{
    EditedSave, PromptInteraction, PromptRuleSaveResult, RuleSaveIntent, SteeringAction,
    SteeringEditorMode, SteeringNavigation,
};
use super::rule_editor::{EditedRule, RuleEditorFile, RuleValidationMode, trim_editor_text};
use super::rule_target::RegisteredRule;
use super::rule_validation::ValidatedEditedRule;
use crate::rule_save::destination::PolicyScope;

#[derive(Clone, Copy)]
struct PromptKeys(u16);

#[derive(Clone, Copy)]
enum Key {
    Expand,
    Tab,
    Escape,
    Approve,
    Deny,
    SaveUser,
    SaveProject,
    EditUserRule,
    EditProjectRule,
    Subcommands,
}

impl PromptKeys {
    fn decode(value: &Object) -> Result<Self> {
        let mut keys = 0;
        for (key, property) in [
            (Key::Expand, "expand"),
            (Key::Tab, "tab"),
            (Key::Escape, "escape"),
            (Key::Approve, "approve"),
            (Key::Deny, "deny"),
            (Key::SaveUser, "saveUser"),
            (Key::SaveProject, "saveProject"),
            (Key::EditUserRule, "editUserRule"),
            (Key::EditProjectRule, "editProjectRule"),
            (Key::Subcommands, "subcommands"),
        ] {
            if value.get_named_property::<bool>(property)? {
                keys |= 1 << key as u16;
            }
        }
        Ok(Self(keys))
    }

    fn for_registered_rule(mut self, rule: &RegisteredRule) -> Self {
        for (supported, keys) in [
            (rule.can_quick_save(), [Key::SaveUser, Key::SaveProject]),
            (rule.can_edit(), [Key::EditUserRule, Key::EditProjectRule]),
        ] {
            if !supported {
                for key in keys {
                    self.0 &= !(1 << key as u16);
                }
            }
        }
        if rule.subcommands().is_empty() {
            self.0 &= !(1 << Key::Subcommands as u16);
        }
        self
    }

    fn pressed(self, key: Key) -> bool {
        self.0 & (1 << key as u16) != 0
    }
}

#[napi(string_enum = "snake_case")]
#[derive(Clone, Copy)]
pub enum PromptInputAction {
    Redraw,
    ForwardToEditor,
    Allow,
    Deny,
    SteerAllow,
    SteerDeny,
    SteerSaveUser,
    SteerSaveProject,
    SaveUser,
    SaveProject,
    SaveSubcommandsUser,
    SaveSubcommandsProject,
    EditUserRule,
    EditProjectRule,
}

type Dispatch = FnArgs<(PromptInputAction, String, bool)>;

#[napi(string_enum = "snake_case")]
pub enum KeyDecision {
    AllowOnce,
    AllowPattern,
    Deny,
}

#[napi(object, object_from_js = false)]
pub struct KeyVerdict {
    pub allowed: Option<bool>,
    pub decision: KeyDecision,
    pub steering: Option<String>,
}

enum ActivatedAction {
    Verdict(KeyDecision, Option<SteeringAction>),
    SaveReviewed(PolicyScope, Option<SteeringAction>),
    SaveSubcommands(PolicyScope),
    EditRule(PolicyScope),
}

impl ActivatedAction {
    fn from_input(action: PromptInputAction) -> Option<Self> {
        use PolicyScope::{Project, User};
        use PromptInputAction as Key;
        use SteeringAction as Steer;
        Some(match action {
            Key::Allow => Self::Verdict(KeyDecision::AllowOnce, None),
            Key::Deny => Self::Verdict(KeyDecision::Deny, None),
            Key::SteerAllow => Self::Verdict(KeyDecision::AllowOnce, Some(Steer::Allow)),
            Key::SteerDeny => Self::Verdict(KeyDecision::Deny, Some(Steer::Deny)),
            Key::SaveUser => Self::SaveReviewed(User, None),
            Key::SaveProject => Self::SaveReviewed(Project, None),
            Key::SteerSaveUser => Self::SaveReviewed(User, Some(Steer::SaveUser)),
            Key::SteerSaveProject => Self::SaveReviewed(Project, Some(Steer::SaveProject)),
            Key::SaveSubcommandsUser => Self::SaveSubcommands(User),
            Key::SaveSubcommandsProject => Self::SaveSubcommands(Project),
            Key::EditUserRule => Self::EditRule(User),
            Key::EditProjectRule => Self::EditRule(Project),
            Key::Redraw | Key::ForwardToEditor => return None,
        })
    }

    fn take_steering_action(&mut self) -> Option<SteeringAction> {
        match self {
            Self::Verdict(_, action) | Self::SaveReviewed(_, action) => action.take(),
            Self::SaveSubcommands(_) | Self::EditRule(_) => None,
        }
    }
}

type ReportRuleSave = FnArgs<(RuleSaveIntent, PolicyScope, PromptRuleSaveResult)>;

struct RulePersistence {
    node: NodeHost,
    project: ProjectConfig,
    report: FunctionRef<ReportRuleSave, ()>,
}

impl RulePersistence {
    fn from_host(host: Object) -> Result<Self> {
        Ok(Self {
            node: NodeHost::from_host(&host.get_named_property::<Object>("nodeHost")?)?,
            project: ProjectConfig::from_host(
                &host.get_named_property::<Object>("projectConfig")?,
            )?,
            report: host
                .get_named_property::<Function<ReportRuleSave, ()>>("report")?
                .create_ref()?,
        })
    }

    fn save(
        &self,
        env: Env,
        interaction: &PromptInteraction,
        intent: RuleSaveIntent,
        scope: PolicyScope,
        edited: Option<EditedSave>,
    ) -> Result<()> {
        let result = interaction.persist_registered_rule(
            env,
            intent,
            scope,
            edited,
            &self.node,
            &self.project,
        );
        self.report(env, intent, scope, result)
    }

    fn report(
        &self,
        env: Env,
        intent: RuleSaveIntent,
        scope: PolicyScope,
        result: PromptRuleSaveResult,
    ) -> Result<()> {
        self.report
            .borrow_back(&env)?
            .call(FnArgs::from((intent, scope, result)))
    }
}

#[napi(string_enum = "snake_case")]
pub enum EditorNoticeLevel {
    Warning,
    Error,
}

type EditorNotice = FnArgs<(String, EditorNoticeLevel)>;

struct RuleEditorHost {
    launch: FunctionRef<String, PromiseRaw<'static, bool>>,
    report: FunctionRef<EditorNotice, ()>,
}

impl RuleEditorHost {
    fn from_host(host: Object) -> Result<Self> {
        Ok(Self {
            launch: host
                .get_named_property::<Function<String, PromiseRaw<'static, bool>>>("launch")?
                .create_ref()?,
            report: host
                .get_named_property::<Function<EditorNotice, ()>>("report")?
                .create_ref()?,
        })
    }

    fn report(&self, env: Env, message: String, level: EditorNoticeLevel) -> Result<()> {
        self.report
            .borrow_back(&env)?
            .call(FnArgs::from((message, level)))
    }
}

struct ActivatedHost {
    inline_expansion: Option<ToolExpansion>,
    redraw: FunctionRef<(), ()>,
    forward_to_editor: FunctionRef<FnArgs<(String, bool)>, ()>,
    steering_text: FunctionRef<bool, String>,
    finish: FunctionRef<KeyVerdict, ()>,
    persistence: RulePersistence,
    editor: RuleEditorHost,
}

impl ActivatedHost {
    fn from_host(host: Object) -> Result<Self> {
        let inline_ui = host.get::<Object>("inlineExpansion")?;
        Ok(Self {
            inline_expansion: inline_ui
                .as_ref()
                .map(ToolExpansion::from_ui)
                .transpose()?
                .flatten(),
            redraw: host
                .get_named_property::<Function<(), ()>>("redraw")?
                .create_ref()?,
            forward_to_editor: host
                .get_named_property::<Function<FnArgs<(String, bool)>, ()>>("forwardToEditor")?
                .create_ref()?,
            steering_text: host
                .get_named_property::<Function<bool, String>>("steeringText")?
                .create_ref()?,
            finish: host
                .get_named_property::<Function<KeyVerdict, ()>>("finish")?
                .create_ref()?,
            persistence: RulePersistence::from_host(host.get_named_property("persistence")?)?,
            editor: RuleEditorHost::from_host(host.get_named_property("editor")?)?,
        })
    }
}

struct InputHost {
    decode: FunctionRef<String, Object<'static>>,
    editor_mode: FunctionRef<(), SteeringEditorMode>,
    cancelled: FunctionRef<(), bool>,
    actions: InputActions,
}

enum InputActions {
    Legacy(FunctionRef<Dispatch, ()>),
    Activated(Box<ActivatedHost>),
}

impl InputHost {
    fn from_host(host: &Object) -> Result<Self> {
        Ok(Self {
            decode: host
                .get_named_property::<Function<String, Object<'static>>>("decode")?
                .create_ref()?,
            editor_mode: host
                .get_named_property::<Function<(), SteeringEditorMode>>("editorMode")?
                .create_ref()?,
            cancelled: host
                .get_named_property::<Function<(), bool>>("cancelled")?
                .create_ref()?,
            actions: match host.get::<Object>("activated")? {
                Some(adapter) => {
                    InputActions::Activated(Box::new(ActivatedHost::from_host(adapter)?))
                }
                None => InputActions::Legacy(
                    host.get_named_property::<Function<Dispatch, ()>>("dispatch")?
                        .create_ref()?,
                ),
            },
        })
    }

    fn activated(&self) -> Option<&ActivatedHost> {
        match &self.actions {
            InputActions::Activated(host) => Some(host),
            InputActions::Legacy(_) => None,
        }
    }

    fn active(&self, env: Env, interaction: &PromptInteraction) -> Result<bool> {
        Ok(interaction.is_open() && !self.cancelled.borrow_back(&env)?.call(())?)
    }

    fn apply_activated(
        self: &Rc<Self>,
        env: Env,
        interaction: &PromptInteraction,
        action: PromptInputAction,
        focused: bool,
    ) -> Result<bool> {
        let (Some(activated), Some(mut action)) =
            (self.activated(), ActivatedAction::from_input(action))
        else {
            return Ok(false);
        };
        let steering = if let Some(steering_action) = action.take_steering_action() {
            let text = activated.steering_text.borrow_back(&env)?.call(focused)?;
            let Some(submission) = interaction
                .steering_submission(steering_action, trim_editor_text(&text).to_owned())
            else {
                return Ok(true);
            };
            submission.message
        } else {
            None
        };
        if !self.active(env, interaction)? {
            return Ok(true);
        }
        match action {
            ActivatedAction::SaveReviewed(scope, _) => {
                self.finish_reviewed_save(env, interaction, activated, scope, steering)?;
            }
            ActivatedAction::Verdict(decision, _) => {
                activated.finish.borrow_back(&env)?.call(KeyVerdict {
                    allowed: Some(matches!(decision, KeyDecision::AllowOnce)),
                    decision,
                    steering,
                })?;
            }
            ActivatedAction::SaveSubcommands(scope) => activated.persistence.save(
                env,
                interaction,
                RuleSaveIntent::Subcommands,
                scope,
                None,
            )?,
            ActivatedAction::EditRule(scope) => {
                self.launch_editor(env, interaction, activated, scope)?;
            }
        }
        Ok(true)
    }

    fn finish_reviewed_save(
        &self,
        env: Env,
        interaction: &PromptInteraction,
        activated: &ActivatedHost,
        scope: PolicyScope,
        steering: Option<String>,
    ) -> Result<()> {
        // This attempt must produce its own current-review receipt.
        interaction.take_saved_approval();
        let intent = if steering.is_some() {
            RuleSaveIntent::Steering
        } else {
            RuleSaveIntent::Review
        };
        activated
            .persistence
            .save(env, interaction, intent, scope, None)?;
        self.complete_saved_review(env, interaction, activated, scope, steering)
    }

    fn complete_saved_review(
        &self,
        env: Env,
        interaction: &PromptInteraction,
        activated: &ActivatedHost,
        scope: PolicyScope,
        steering: Option<String>,
    ) -> Result<()> {
        if interaction.has_saved_approval_in(scope) && self.active(env, interaction)? {
            activated.finish.borrow_back(&env)?.call(KeyVerdict {
                allowed: None,
                decision: KeyDecision::AllowPattern,
                steering,
            })?;
        }
        Ok(())
    }

    fn launch_editor(
        self: &Rc<Self>,
        env: Env,
        interaction: &PromptInteraction,
        activated: &ActivatedHost,
        scope: PolicyScope,
    ) -> Result<()> {
        let Some(buffer) = interaction.rule_editor_buffer(scope) else {
            interaction.end_rule_edit();
            return Ok(());
        };
        let fs = activated.persistence.node.file_system();
        let file = match RuleEditorFile::create(env, fs, &buffer) {
            Ok(file) => Rc::new(file),
            Err(error) => {
                interaction.end_rule_edit();
                return activated
                    .editor
                    .report(env, error.reason, EditorNoticeLevel::Error);
            }
        };
        let scheduled = self.active(env, interaction).and_then(|active| {
            if !active {
                file.remove(env, fs);
                interaction.end_rule_edit();
                return Ok(());
            }
            let launched = activated
                .editor
                .launch
                .borrow_back(&env)?
                .call(file.path.clone())?;
            self.handle_editor_return(launched, interaction, scope, Rc::clone(&file))
        });
        if let Err(error) = scheduled {
            file.remove(env, fs);
            interaction.end_rule_edit();
            return activated
                .editor
                .report(env, error.reason, EditorNoticeLevel::Error);
        }
        Ok(())
    }

    fn handle_editor_return(
        self: &Rc<Self>,
        pending: PromiseRaw<'static, bool>,
        interaction: &PromptInteraction,
        scope: PolicyScope,
        file: Rc<RuleEditorFile>,
    ) -> Result<()> {
        let saving = Rc::clone(self);
        let editing = interaction.clone();
        let read_file = Rc::clone(&file);
        let cleanup = Rc::clone(self);
        let finished = interaction.clone();
        let reporting = Rc::clone(self);
        let report_target = interaction.clone();
        let mut saved = pending.then(move |reply| {
            let validation = if reply.value && saving.active(reply.env, &editing)? {
                saving.save_edited_file(reply.env, &editing, scope, &read_file)?
            } else {
                PromiseRaw::resolve(&reply.env, ())?
            };
            Ok(validation.to_unknown())
        })?;
        saved
            .finally(move |env| {
                if let Some(activated) = cleanup.activated() {
                    file.remove(env, activated.persistence.node.file_system());
                }
                finished.end_rule_edit();
                Ok(())
            })?
            .catch::<Unknown<'static>, (), _>(move |failure| {
                if let Some(activated) = reporting.activated()
                    && matches!(reporting.active(failure.env, &report_target), Ok(true))
                {
                    let message = failure
                        .value
                        .coerce_to_string()
                        .and_then(napi::JsString::into_utf8)
                        .and_then(napi::JsStringUtf8::into_owned)
                        .unwrap_or_else(|_| {
                            "Could not read the edited permission rule.".to_owned()
                        });
                    let _ = activated
                        .editor
                        .report(failure.env, message, EditorNoticeLevel::Error);
                }
                Ok(())
            })?;
        Ok(())
    }

    fn save_edited_file(
        self: &Rc<Self>,
        env: Env,
        interaction: &PromptInteraction,
        scope: PolicyScope,
        file: &RuleEditorFile,
    ) -> Result<PromiseRaw<'static, ()>> {
        let Some(activated) = self.activated() else {
            return PromiseRaw::resolve(&env, ());
        };
        let worker = interaction.rule_worker();
        let mode = if worker.is_some() {
            RuleValidationMode::BoundedWorker
        } else {
            RuleValidationMode::Compatibility
        };
        let rule = file.read(env, activated.persistence.node.file_system(), mode)?;
        if !self.active(env, interaction)? {
            return PromiseRaw::resolve(&env, ());
        }
        match rule {
            EditedRule::Rule(rule) => {
                if let Some(worker) = worker {
                    let saving = Rc::clone(self);
                    let editing = interaction.clone();
                    return worker.check(env, &rule)?.then(move |reply| {
                        if let Some(rule) = ValidatedEditedRule::accept(rule, &reply.value) {
                            saving.persist_edited_rule(
                                reply.env,
                                &editing,
                                scope,
                                EditedSave::Validated(rule),
                            )?;
                        } else if saving.active(reply.env, &editing)?
                            && let Some(activated) = saving.activated()
                        {
                            activated.editor.report(
                                reply.env,
                                "Could not validate the edited permission rule. No rule was saved."
                                    .to_owned(),
                                EditorNoticeLevel::Warning,
                            )?;
                        }
                        Ok(())
                    });
                }
                self.persist_edited_rule(env, interaction, scope, EditedSave::Compatibility(rule))?;
            }
            EditedRule::IncompleteDraft => activated.editor.report(
                env,
                "Provide at least one regex and remove unused placeholders.".to_owned(),
                EditorNoticeLevel::Warning,
            )?,
            EditedRule::None => {}
        }
        PromiseRaw::resolve(&env, ())
    }

    fn persist_edited_rule(
        &self,
        env: Env,
        interaction: &PromptInteraction,
        scope: PolicyScope,
        rule: EditedSave,
    ) -> Result<()> {
        let Some(activated) = self.activated() else {
            return Ok(());
        };
        if !self.active(env, interaction)? {
            return Ok(());
        }
        interaction.take_saved_approval();
        activated
            .persistence
            .save(env, interaction, RuleSaveIntent::Edited, scope, Some(rule))?;
        self.complete_saved_review(env, interaction, activated, scope, None)
    }
}

pub(crate) fn create<'env>(
    env: &'env Env,
    interaction: PromptInteraction,
    host: &Object,
) -> Result<Function<'env, String, ()>> {
    let host = Rc::new(InputHost::from_host(host)?);
    env.create_function_from_closure("handlePermissionPromptInput", move |ctx| {
        if !host.active(*ctx.env, &interaction)? {
            return Ok(());
        }
        let data: String = ctx.get(0)?;
        let keys = PromptKeys::decode(&host.decode.borrow_back(ctx.env)?.call(data.clone())?)?;
        let mut keys = match interaction.registered_rule() {
            Some(rule) if host.activated().is_some() => keys.for_registered_rule(rule),
            _ => keys,
        };
        if !host.active(*ctx.env, &interaction)? {
            return Ok(());
        }
        if keys.pressed(Key::Expand)
            && let Some(expansion) = host.activated().and_then(|ui| ui.inline_expansion.as_ref())
        {
            expansion.toggle(ctx.env)?;
            keys.0 &= !(1 << Key::Expand as u16);
            if !host.active(*ctx.env, &interaction)? {
                return Ok(());
            }
        }
        let submits_steering = keys.pressed(Key::Approve)
            || keys.pressed(Key::Deny)
            || keys.pressed(Key::SaveUser)
            || keys.pressed(Key::SaveProject);
        let mode = if !keys.pressed(Key::Expand) && !submits_steering && interaction.is_steering() {
            let mode = host.editor_mode.borrow_back(ctx.env)?.call(())?;
            if !host.active(*ctx.env, &interaction)? {
                return Ok(());
            }
            mode
        } else {
            SteeringEditorMode::Plain
        };
        if let Some(action) = route(&interaction, keys, &data, mode) {
            let focused = ctx
                .this::<Object>()?
                .get_named_property::<bool>("focused")
                .unwrap_or(false);
            if !host.active(*ctx.env, &interaction)?
                || host.apply_activated(*ctx.env, &interaction, action, focused)?
            {
                return Ok(());
            }
            match &host.actions {
                InputActions::Legacy(dispatch) => dispatch
                    .borrow_back(ctx.env)?
                    .call(FnArgs::from((action, data, focused)))?,
                InputActions::Activated(ui) => match action {
                    PromptInputAction::Redraw => ui.redraw.borrow_back(ctx.env)?.call(())?,
                    PromptInputAction::ForwardToEditor => ui
                        .forward_to_editor
                        .borrow_back(ctx.env)?
                        .call(FnArgs::from((data, focused)))?,
                    _ => return Err(napi::Error::from_reason("Unrouted activated prompt action")),
                },
            }
        }
        Ok(())
    })
}

fn route(
    interaction: &PromptInteraction,
    keys: PromptKeys,
    input: &str,
    mode: SteeringEditorMode,
) -> Option<PromptInputAction> {
    use PromptInputAction as Action;
    if keys.pressed(Key::Expand) {
        interaction.toggle_preview();
        return Some(Action::Redraw);
    }
    if interaction.is_steering() {
        return Some(route_steering(interaction, keys, mode));
    }
    if interaction.subcommands_open() {
        if keys.pressed(Key::Escape) {
            interaction.close_subcommands();
        } else if !interaction.select_subcommand_text(input) {
            return if keys.pressed(Key::SaveUser) {
                Some(Action::SaveSubcommandsUser)
            } else if keys.pressed(Key::SaveProject) {
                Some(Action::SaveSubcommandsProject)
            } else {
                None
            };
        }
        return Some(Action::Redraw);
    }
    Some(if keys.pressed(Key::Tab) {
        interaction.navigate_steering(SteeringNavigation::Tab, mode);
        Action::Redraw
    } else if keys.pressed(Key::Approve) {
        Action::Allow
    } else if keys.pressed(Key::Subcommands) && interaction.open_subcommands() {
        Action::Redraw
    } else if keys.pressed(Key::SaveUser) {
        Action::SaveUser
    } else if keys.pressed(Key::SaveProject) {
        Action::SaveProject
    } else if keys.pressed(Key::EditUserRule) {
        return interaction
            .begin_rule_edit()
            .then_some(Action::EditUserRule);
    } else if keys.pressed(Key::EditProjectRule) {
        return interaction
            .begin_rule_edit()
            .then_some(Action::EditProjectRule);
    } else if keys.pressed(Key::Deny) {
        Action::Deny
    } else {
        Action::Redraw
    })
}

fn route_steering(
    interaction: &PromptInteraction,
    keys: PromptKeys,
    mode: SteeringEditorMode,
) -> PromptInputAction {
    use PromptInputAction as Action;
    if keys.pressed(Key::Approve) {
        return Action::SteerAllow;
    }
    if keys.pressed(Key::SaveUser) {
        return Action::SteerSaveUser;
    }
    if keys.pressed(Key::SaveProject) {
        return Action::SteerSaveProject;
    }
    if keys.pressed(Key::Deny) {
        return Action::SteerDeny;
    }
    let key = if keys.pressed(Key::Escape) {
        SteeringNavigation::Escape
    } else if keys.pressed(Key::Tab) {
        SteeringNavigation::Tab
    } else {
        SteeringNavigation::Input
    };
    if interaction.navigate_steering(key, mode) {
        Action::ForwardToEditor
    } else {
        Action::Redraw
    }
}
