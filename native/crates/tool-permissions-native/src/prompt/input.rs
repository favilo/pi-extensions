use napi::bindgen_prelude::{FnArgs, Function, FunctionRef, JsObjectValue, Object};
use napi::{Env, Result};
use napi_derive::napi;

use super::interaction::{
    PromptInteraction, SteeringAction, SteeringEditorMode, SteeringNavigation,
};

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
    Deny,
}

#[napi(object, object_from_js = false)]
pub struct KeyVerdict {
    pub allowed: bool,
    pub decision: KeyDecision,
    pub steering: Option<String>,
}

struct VerdictHost {
    steering_text: FunctionRef<bool, String>,
    finish: FunctionRef<KeyVerdict, ()>,
}

impl VerdictHost {
    fn from_host(host: Object) -> Result<Self> {
        Ok(Self {
            steering_text: host
                .get_named_property::<Function<bool, String>>("steeringText")?
                .create_ref()?,
            finish: host
                .get_named_property::<Function<KeyVerdict, ()>>("finish")?
                .create_ref()?,
        })
    }
}

struct InputHost {
    decode: FunctionRef<String, Object<'static>>,
    editor_mode: FunctionRef<(), SteeringEditorMode>,
    cancelled: FunctionRef<(), bool>,
    dispatch: FunctionRef<Dispatch, ()>,
    verdict: Option<VerdictHost>,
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
            verdict: host
                .get::<Object>("verdict")?
                .map(VerdictHost::from_host)
                .transpose()?,
        })
    }

    fn active(&self, env: Env, interaction: &PromptInteraction) -> Result<bool> {
        Ok(interaction.is_open() && !self.cancelled.borrow_back(&env)?.call(())?)
    }

    fn finish_verdict(
        &self,
        env: &Env,
        interaction: &PromptInteraction,
        action: &PromptInputAction,
        focused: bool,
    ) -> Result<bool> {
        use PromptInputAction::{Allow, Deny, SteerAllow, SteerDeny};
        let Some(verdict) = &self.verdict else {
            return Ok(false);
        };
        let (allowed, steered) = match action {
            Allow => (true, false),
            Deny => (false, false),
            SteerAllow => (true, true),
            SteerDeny => (false, true),
            _ => return Ok(false),
        };
        let steering = if steered {
            let text = verdict.steering_text.borrow_back(env)?.call(focused)?;
            let action = if allowed {
                SteeringAction::Allow
            } else {
                SteeringAction::Deny
            };
            let Some(submission) =
                interaction.steering_submission(action, trim_editor_text(&text).to_owned())
            else {
                return Ok(true);
            };
            submission.message
        } else {
            None
        };
        if self.active(*env, interaction)? {
            let decision = if allowed {
                KeyDecision::AllowOnce
            } else {
                KeyDecision::Deny
            };
            verdict.finish.borrow_back(env)?.call(KeyVerdict {
                allowed,
                decision,
                steering,
            })?;
        }
        Ok(true)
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
    let host = InputHost::from_host(host)?;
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
                || host.finish_verdict(ctx.env, &interaction, &action, focused)?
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
