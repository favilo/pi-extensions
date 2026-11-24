use napi::bindgen_prelude::{FnArgs, Function, FunctionRef, JsObjectValue, Object};
use napi::{Env, Result};
use napi_derive::napi;

use super::interaction::{PromptInteraction, SteeringEditorMode, SteeringNavigation};

#[napi(object)]
pub struct PromptKeys {
    pub expand: bool,
    pub tab: bool,
    pub escape: bool,
    pub approve: bool,
    pub deny: bool,
    pub save_user: bool,
    pub save_project: bool,
    pub edit_rule: bool,
    pub subcommands: bool,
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
    EditRule,
}

type Dispatch = FnArgs<(PromptInputAction, String, bool)>;

struct InputHost {
    decode: FunctionRef<String, PromptKeys>,
    editor_mode: FunctionRef<(), SteeringEditorMode>,
    cancelled: FunctionRef<(), bool>,
    dispatch: FunctionRef<Dispatch, ()>,
}

impl InputHost {
    fn from_host(host: &Object) -> Result<Self> {
        Ok(Self {
            decode: host
                .get_named_property::<Function<String, PromptKeys>>("decode")?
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
        })
    }

    fn active(&self, env: &Env, interaction: &PromptInteraction) -> Result<bool> {
        Ok(interaction.is_open() && !self.cancelled.borrow_back(env)?.call(())?)
    }
}

pub(crate) fn create<'env>(
    env: &'env Env,
    interaction: PromptInteraction,
    host: &Object,
) -> Result<Function<'env, String, ()>> {
    let host = InputHost::from_host(host)?;
    env.create_function_from_closure("handlePermissionPromptInput", move |ctx| {
        if !host.active(ctx.env, &interaction)? {
            return Ok(());
        }
        let data: String = ctx.get(0)?;
        let keys = host.decode.borrow_back(ctx.env)?.call(data.clone())?;
        if !host.active(ctx.env, &interaction)? {
            return Ok(());
        }
        let submits_steering = keys.approve || keys.deny || keys.save_user || keys.save_project;
        let mode = if !keys.expand && !submits_steering && interaction.is_steering() {
            let mode = host.editor_mode.borrow_back(ctx.env)?.call(())?;
            if !host.active(ctx.env, &interaction)? {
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
            if !host.active(ctx.env, &interaction)? {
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
    if keys.expand {
        interaction.toggle_preview();
        return Some(Action::Redraw);
    }
    if interaction.is_steering() {
        return Some(route_steering(interaction, keys, mode));
    }
    if interaction.subcommands_open() {
        if keys.escape {
            interaction.close_subcommands();
        } else if !interaction.select_subcommand(input.to_owned()) {
            return if keys.save_user {
                Some(Action::SaveSubcommandsUser)
            } else if keys.save_project {
                Some(Action::SaveSubcommandsProject)
            } else {
                None
            };
        }
        return Some(Action::Redraw);
    }
    Some(if keys.tab {
        interaction.navigate_steering(SteeringNavigation::Tab, mode);
        Action::Redraw
    } else if keys.approve {
        Action::Allow
    } else if keys.subcommands && interaction.open_subcommands() {
        Action::Redraw
    } else if keys.save_user {
        Action::SaveUser
    } else if keys.save_project {
        Action::SaveProject
    } else if keys.edit_rule {
        return interaction.begin_rule_edit().then_some(Action::EditRule);
    } else if keys.deny {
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
    if keys.approve {
        return Action::SteerAllow;
    }
    if keys.save_user {
        return Action::SteerSaveUser;
    }
    if keys.save_project {
        return Action::SteerSaveProject;
    }
    if keys.deny {
        return Action::SteerDeny;
    }
    let key = if keys.escape {
        SteeringNavigation::Escape
    } else if keys.tab {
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
