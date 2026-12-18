use napi::bindgen_prelude::{FnArgs, Function, FunctionRef, JsObjectValue, Object};
use napi::{Env, Result};
use napi_derive::napi;
use pi_api::ThemeText;

use super::interaction::{PromptInteraction, SteeringEditorMode};

#[napi(object)]
pub struct PromptRenderModel {
    pub title: String,
    pub call_reference: Option<String>,
    pub sticky_header: Option<String>,
    pub can_save: Option<bool>,
    pub edit_only: Option<bool>,
    pub published_preview: bool,
    pub subcommands: Option<Vec<String>>,
}

#[napi(string_enum = "snake_case")]
pub enum PromptStyle {
    Heading,
    Muted,
    Dim,
    Success,
}

type Styled = FnArgs<(PromptStyle, String, u32)>;
type Wrap = FnArgs<(String, u32, String)>;

struct DirectText {
    theme: ThemeText,
    wrap: FunctionRef<Wrap, Vec<String>>,
    body: String,
}

impl DirectText {
    fn from_host(host: Object) -> Result<Self> {
        Ok(Self {
            theme: ThemeText::new(&host.get_named_property("theme")?)?,
            wrap: host
                .get_named_property::<Function<Wrap, Vec<String>>>("wrap")?
                .create_ref()?,
            body: host.get_named_property("body")?,
        })
    }

    fn wrap(&self, env: Env, text: String, width: u32) -> Result<Vec<String>> {
        let prefix = self.theme.color(&env, "muted", "… ".to_owned())?;
        self.wrap
            .borrow_back(&env)?
            .call(FnArgs::from((text, width, prefix)))
    }
}

enum PromptText {
    Direct(DirectText),
    Legacy {
        styled: FunctionRef<Styled, Vec<String>>,
        body: FunctionRef<u32, Vec<String>>,
    },
}

impl PromptText {
    fn styled(
        &self,
        env: Env,
        style: PromptStyle,
        text: String,
        width: u32,
    ) -> Result<Vec<String>> {
        match self {
            Self::Direct(direct) => {
                let text = match style {
                    PromptStyle::Heading => {
                        direct
                            .theme
                            .color(&env, "accent", direct.theme.bold(&env, text)?)?
                    }
                    PromptStyle::Muted => direct.theme.color(&env, "muted", text)?,
                    PromptStyle::Dim => direct.theme.color(&env, "dim", text)?,
                    PromptStyle::Success => direct.theme.color(&env, "success", text)?,
                };
                direct.wrap(env, text, width)
            }
            Self::Legacy { styled, .. } => styled
                .borrow_back(&env)?
                .call(FnArgs::from((style, text, width))),
        }
    }

    fn body(&self, env: Env, width: u32) -> Result<Vec<String>> {
        match self {
            Self::Direct(direct) => {
                let mut lines = Vec::new();
                for line in direct.body.split('\n') {
                    lines.extend(direct.wrap(env, line.to_owned(), width)?);
                }
                Ok(lines)
            }
            Self::Legacy { body, .. } => body.borrow_back(&env)?.call(width),
        }
    }
}

struct PromptPainter {
    text: PromptText,
    editor: FunctionRef<u32, Vec<String>>,
    editor_mode: FunctionRef<(), SteeringEditorMode>,
    has_message: FunctionRef<(), bool>,
}

impl PromptPainter {
    fn from_host(host: &Object) -> Result<Self> {
        Ok(Self {
            text: if let Some(text) = host.get::<Object>("text")? {
                PromptText::Direct(DirectText::from_host(text)?)
            } else {
                PromptText::Legacy {
                    styled: host
                        .get_named_property::<Function<Styled, Vec<String>>>("styled")?
                        .create_ref()?,
                    body: host
                        .get_named_property::<Function<u32, Vec<String>>>("body")?
                        .create_ref()?,
                }
            },
            editor: host
                .get_named_property::<Function<u32, Vec<String>>>("editor")?
                .create_ref()?,
            editor_mode: host
                .get_named_property::<Function<(), SteeringEditorMode>>("editorMode")?
                .create_ref()?,
            has_message: host
                .get_named_property::<Function<(), bool>>("hasMessage")?
                .create_ref()?,
        })
    }
}

pub(crate) fn create<'env>(
    env: &'env Env,
    interaction: PromptInteraction,
    model: PromptRenderModel,
    host: &Object,
) -> Result<Function<'env, u32, Vec<String>>> {
    let painter = PromptPainter::from_host(host)?;
    env.create_function_from_closure("renderPermissionPrompt", move |ctx| {
        if !interaction.is_open() {
            return Ok(Vec::new());
        }
        let width = ctx.get::<u32>(0)?;
        if interaction.subcommands_open() {
            let commands = interaction.registered_rule().map_or_else(
                || model.subcommands.as_deref().unwrap_or_default(),
                |rule| rule.subcommands(),
            );
            return render_subcommands(
                &interaction,
                commands,
                model.call_reference.as_deref(),
                |style, text| painter.text.styled(*ctx.env, style, text, width),
            );
        }
        render_review(*ctx.env, &interaction, &model, &painter, width)
    })
}

fn render_subcommands(
    interaction: &PromptInteraction,
    commands: &[String],
    call_reference: Option<&str>,
    paint: impl Fn(PromptStyle, String) -> Result<Vec<String>>,
) -> Result<Vec<String>> {
    let mut lines = paint(
        PromptStyle::Heading,
        "Subcommand Rule Saving Mode:".to_owned(),
    )?;
    if let Some(reference) = call_reference {
        lines.extend(paint(PromptStyle::Muted, reference.to_owned())?);
    }
    let indices = interaction.selected_subcommand_indices();
    for (index, command) in commands.iter().enumerate() {
        let selected =
            u32::try_from(index).is_ok_and(|index| indices.binary_search(&index).is_ok());
        let (style, checkbox) = if selected {
            (PromptStyle::Success, "[x]")
        } else {
            (PromptStyle::Dim, "[ ]")
        };
        lines.extend(paint(
            style,
            format!("  {checkbox} {}. {command}", index + 1),
        )?);
    }
    lines.push(String::new());
    lines.extend(paint(
        PromptStyle::Dim,
        format!(
            "1-{} toggle • a select all • Ctrl+A save project • Ctrl+Shift+A save user • Esc exit",
            commands.len()
        ),
    )?);
    Ok(lines)
}

fn render_review(
    env: Env,
    interaction: &PromptInteraction,
    model: &PromptRenderModel,
    painter: &PromptPainter,
    width: u32,
) -> Result<Vec<String>> {
    let style = |color, text| painter.text.styled(env, color, text, width);
    let mut lines = style(PromptStyle::Heading, model.title.clone())?;
    if let Some(reference) = &model.call_reference {
        lines.extend(style(PromptStyle::Muted, reference.clone())?);
    }
    if let Some(sticky) = model.sticky_header.as_ref().filter(|text| !text.is_empty()) {
        lines.extend(style(PromptStyle::Muted, sticky.clone())?);
    }
    let content_width = width.saturating_sub(2).max(1);
    lines.push(String::new());
    if model.published_preview {
        lines.extend(style(
            PromptStyle::Muted,
            "Review permission preview above in terminal scrollback.".to_owned(),
        )?);
    } else {
        lines.extend(painter.text.body(env, content_width)?);
    }
    lines.push(String::new());
    let (mode, has_message) = if interaction.is_steering() {
        (
            painter.editor_mode.borrow_back(&env)?.call(())?,
            painter.has_message.borrow_back(&env)?.call(())?,
        )
    } else {
        (SteeringEditorMode::Plain, false)
    };
    let (can_save, edit_only) = match interaction.registered_rule() {
        Some(rule) => (
            rule.can_quick_save(),
            rule.can_edit() && !rule.can_quick_save(),
        ),
        None => (
            model.can_save.unwrap_or(false),
            model.edit_only.unwrap_or(false),
        ),
    };
    let mut hints = interaction.render_hints(mode, can_save, has_message);
    if edit_only && !interaction.is_steering() {
        hints
            .approval
            .push_str(" • Ctrl+E edit repo rule • Ctrl+Shift+E edit user rule");
    }
    if let Some(hint) = hints.steering {
        lines.extend(painter.editor.borrow_back(&env)?.call(content_width)?);
        lines.extend(style(PromptStyle::Dim, hint)?);
    }
    lines.extend(style(PromptStyle::Dim, hints.navigation)?);
    lines.extend(style(PromptStyle::Dim, hints.approval)?);
    Ok(lines)
}
