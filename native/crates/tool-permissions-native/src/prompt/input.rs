use napi::bindgen_prelude::{
    FnArgs, Function, FunctionRef, JsObjectValue, Object, PromiseRaw, Unknown,
};
use napi::{Env, Result};
use napi_derive::napi;
use pi_api::{NodeHost, ProjectConfig};
use std::rc::Rc;

use super::interaction::{
    PromptInteraction, PromptRuleSaveResult, RuleSaveIntent, RuleSaveOutcome, SteeringAction,
    SteeringEditorMode, SteeringNavigation,
};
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
        env: &Env,
        interaction: &PromptInteraction,
        intent: RuleSaveIntent,
        scope: PolicyScope,
        rule_json: Option<String>,
    ) -> Result<()> {
        let result = interaction.persist_registered_rule(
            *env,
            intent,
            scope,
            rule_json,
            &self.node,
            &self.project,
        );
        self.report(env, intent, scope, result)
    }

    fn report(
        &self,
        env: &Env,
        intent: RuleSaveIntent,
        scope: PolicyScope,
        result: PromptRuleSaveResult,
    ) -> Result<()> {
        self.report
            .borrow_back(env)?
            .call(FnArgs::from((intent, scope, result)))
    }
}

struct ActivatedHost {
    steering_text: FunctionRef<bool, String>,
    finish: FunctionRef<KeyVerdict, ()>,
    persistence: RulePersistence,
    edit_rule: FunctionRef<PolicyScope, PromiseRaw<'static, Option<String>>>,
}

impl ActivatedHost {
    fn from_host(host: Object) -> Result<Self> {
        Ok(Self {
            steering_text: host
                .get_named_property::<Function<bool, String>>("steeringText")?
                .create_ref()?,
            finish: host
                .get_named_property::<Function<KeyVerdict, ()>>("finish")?
                .create_ref()?,
            persistence: RulePersistence::from_host(host.get_named_property("persistence")?)?,
            edit_rule: host
                .get_named_property::<Function<PolicyScope, PromiseRaw<'static, Option<String>>>>(
                    "editRule",
                )?
                .create_ref()?,
        })
    }
}

struct InputHost {
    decode: FunctionRef<String, Object<'static>>,
    editor_mode: FunctionRef<(), SteeringEditorMode>,
    cancelled: FunctionRef<(), bool>,
    dispatch: FunctionRef<Dispatch, ()>,
    activated: Option<ActivatedHost>,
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
            dispatch: host
                .get_named_property::<Function<Dispatch, ()>>("dispatch")?
                .create_ref()?,
            activated: host
                .get::<Object>("activated")?
                .map(ActivatedHost::from_host)
                .transpose()?,
        })
    }

    fn active(&self, env: Env, interaction: &PromptInteraction) -> Result<bool> {
        Ok(interaction.is_open() && !self.cancelled.borrow_back(&env)?.call(())?)
    }

    fn apply_activated(
        self: &Rc<Self>,
        env: &Env,
        interaction: &PromptInteraction,
        action: PromptInputAction,
        focused: bool,
    ) -> Result<bool> {
        let (Some(activated), Some(mut action)) =
            (&self.activated, ActivatedAction::from_input(action))
        else {
            return Ok(false);
        };
        let steering = if let Some(steering_action) = action.take_steering_action() {
            let text = activated.steering_text.borrow_back(env)?.call(focused)?;
            let Some(submission) = interaction
                .steering_submission(steering_action, trim_editor_text(&text).to_owned())
            else {
                return Ok(true);
            };
            submission.message
        } else {
            None
        };
        if !self.active(*env, interaction)? {
            return Ok(true);
        }
        match action {
            ActivatedAction::SaveReviewed(scope, _) => {
                self.finish_reviewed_save(env, interaction, activated, scope, steering)?
            }
            ActivatedAction::Verdict(decision, _) => {
                activated.finish.borrow_back(env)?.call(KeyVerdict {
                    allowed: Some(matches!(decision, KeyDecision::AllowOnce)),
                    decision,
                    steering,
                })?
            }
            ActivatedAction::SaveSubcommands(scope) => activated.persistence.save(
                env,
                interaction,
                RuleSaveIntent::Subcommands,
                scope,
                None,
            )?,
            ActivatedAction::EditRule(scope) => {
                self.launch_editor(env, interaction, activated, scope)?
            }
        }
        Ok(true)
    }

    fn finish_reviewed_save(
        &self,
        env: &Env,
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
        env: &Env,
        interaction: &PromptInteraction,
        activated: &ActivatedHost,
        scope: PolicyScope,
        steering: Option<String>,
    ) -> Result<()> {
        if interaction.has_saved_approval_in(scope) && self.active(*env, interaction)? {
            activated.finish.borrow_back(env)?.call(KeyVerdict {
                allowed: None,
                decision: KeyDecision::AllowPattern,
                steering,
            })?;
        }
        Ok(())
    }

    fn launch_editor(
        self: &Rc<Self>,
        env: &Env,
        interaction: &PromptInteraction,
        activated: &ActivatedHost,
        scope: PolicyScope,
    ) -> Result<()> {
        let pending = activated
            .edit_rule
            .borrow_back(env)
            .and_then(|edit| edit.call(scope));
        let scheduled =
            pending.and_then(|pending| self.handle_editor_return(pending, interaction, scope));
        if scheduled.is_err() {
            interaction.end_rule_edit();
        }
        scheduled
    }

    fn handle_editor_return(
        self: &Rc<Self>,
        pending: PromiseRaw<'static, Option<String>>,
        interaction: &PromptInteraction,
        scope: PolicyScope,
    ) -> Result<()> {
        let saving = Rc::clone(self);
        let editing = interaction.clone();
        let finished = interaction.clone();
        let reporting = Rc::clone(self);
        let report_target = interaction.clone();
        let mut saved = pending.then(move |reply| {
            if let (Some(activated), Some(rule)) = (&saving.activated, reply.value)
                && saving.active(reply.env, &editing)?
            {
                editing.take_saved_approval();
                activated.persistence.save(
                    &reply.env,
                    &editing,
                    RuleSaveIntent::Edited,
                    scope,
                    Some(rule),
                )?;
                saving.complete_saved_review(&reply.env, &editing, activated, scope, None)?;
            }
            Ok(())
        })?;
        saved
            .finally(move |_| {
                finished.end_rule_edit();
                Ok(())
            })?
            .catch(
                move |failure: napi::bindgen_prelude::CallbackContext<Unknown<'static>>| {
                    if let Some(activated) = &reporting.activated
                        && matches!(reporting.active(failure.env, &report_target), Ok(true))
                    {
                        let _ = activated.persistence.report(
                            &failure.env,
                            RuleSaveIntent::Edited,
                            scope,
                            PromptRuleSaveResult {
                                outcome: RuleSaveOutcome::Failed,
                                destination: None,
                                count: 0,
                            },
                        );
                    }
                    Ok(())
                },
            )?;
        Ok(())
    }
}

fn trim_editor_text(text: &str) -> &str {
    // Preserve JavaScript String.trim semantics for the Pi editor adapter.
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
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
        if !host.active(*ctx.env, &interaction)? {
            return Ok(());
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
                || host.apply_activated(ctx.env, &interaction, action, focused)?
            {
                return Ok(());
            }
            host.dispatch
                .borrow_back(ctx.env)?
                .call(FnArgs::from((action, data, focused)))?;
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
