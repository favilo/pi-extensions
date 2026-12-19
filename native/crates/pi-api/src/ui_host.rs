use napi::bindgen_prelude::{
    FnArgs, Function, FunctionRef, JsObjectValue, Object, PromiseRaw, Unknown,
};
use napi::{Env, Result};

use crate::bind_arguments;

/// The exact Pi TUI shapes are deliberately opaque at this boundary. These
/// aliases keep them constrained to named adapter methods instead of leaking
/// generic JavaScript values through interactive permission services.
type ConfirmOptions = Unknown<'static>;
type CustomComponentFactory = Unknown<'static>;
type HostEditorComponent = Unknown<'static>;
type HostConfirmation = Unknown<'static>;
type HostCustomPrompt = PromiseRaw<'static, ()>;

type Confirm = FunctionRef<(String, String, ConfirmOptions), HostConfirmation>;
type Custom = FunctionRef<FnArgs<(CustomComponentFactory,)>, HostCustomPrompt>;
type Notify = FunctionRef<FnArgs<(String, String)>, ()>;
type EditorComponent = FunctionRef<(), HostEditorComponent>;
type DrawText = FnArgs<(String, u32)>;

/// Pi's theme methods, bound to their original JavaScript receiver.
pub struct ThemeText {
    color: FunctionRef<FnArgs<(String, String)>, String>,
    bold: FunctionRef<String, String>,
}

impl ThemeText {
    /// # Errors
    /// The theme cannot supply its foreground or bold formatter.
    pub fn new(theme: &Object) -> Result<Self> {
        Ok(Self {
            color: bind_required(theme, "fg")?,
            bold: bind_required(theme, "bold")?,
        })
    }

    /// # Errors
    /// The host theme could not apply the requested color.
    pub fn color(&self, env: &Env, color: &str, text: String) -> Result<String> {
        self.color
            .borrow_back(env)?
            .call(FnArgs::from((color.to_owned(), text)))
    }

    /// # Errors
    /// The host theme could not apply bold text.
    pub fn bold(&self, env: &Env, text: String) -> Result<String> {
        self.bold.borrow_back(env)?.call(text)
    }
}

/// The Pi TUI capability for expanding inline tool cards.
pub struct ToolExpansion {
    get: FunctionRef<(), bool>,
    set: FunctionRef<bool, ()>,
}

impl ToolExpansion {
    /// # Errors
    /// Pi exposes an invalid expansion capability or the setter cannot be bound.
    pub fn from_ui(ui: &Object) -> Result<Option<Self>> {
        let (Some(get), Some(set)) = (
            ui.get::<Function<(), bool>>("getToolsExpanded")?,
            ui.get::<Function<bool, ()>>("setToolsExpanded")?,
        ) else {
            return Ok(None);
        };
        Ok(Some(Self {
            get: get.bind(*ui)?.create_ref()?,
            set: set.bind(*ui)?.create_ref()?,
        }))
    }

    /// # Errors
    /// Pi cannot expand the tool cards.
    pub fn expand(&self, env: &Env) -> Result<()> {
        self.set.borrow_back(env)?.call(true)
    }

    /// # Errors
    /// Pi cannot read or change the tool expansion state.
    pub fn toggle(&self, env: &Env) -> Result<()> {
        let expanded = self.get.borrow_back(env)?.call(())?;
        self.set.borrow_back(env)?.call(!expanded)
    }
}

/// Draws prepared text using Pi's terminal width and styling rules.
pub struct TextRenderer(FunctionRef<DrawText, Vec<String>>);

impl TextRenderer {
    pub(crate) fn from_host(source: &Object) -> Result<Self> {
        Ok(Self(bind_required(source, "renderText")?))
    }

    /// Draw prepared text at the specified terminal width.
    ///
    /// # Errors
    /// Returns an error if the host renderer is unavailable or cannot draw the text.
    pub fn draw(&self, env: &Env, text: String, width: u32) -> Result<Vec<String>> {
        self.0.borrow_back(env)?.call(FnArgs::from((text, width)))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum UiError {
    #[error("interactive UI capability is unavailable: {0}")]
    CapabilityUnavailable(&'static str),
}

/// Environment-bound references to all capabilities required by a Rust-owned
/// permission surface. The UI object is used only while constructing this
/// value. References preserve the host receiver and can only be borrowed back
/// on the live N-API environment.
pub struct Ui {
    confirm: Confirm,
    custom: Custom,
    notify: Notify,
    editor_component: EditorComponent,
}

impl Ui {
    /// Invoke confirmation without requiring TUI-only capabilities on RPC hosts.
    ///
    /// # Errors
    /// Pi cannot invoke confirmation or return a confirmation promise.
    pub fn request_confirmation(
        ui: Object,
        title: String,
        body: String,
        options: Object,
    ) -> Result<PromiseRaw<'static, bool>> {
        let confirm: Function<FnArgs<(String, String, Object)>, PromiseRaw<bool>> =
            ui.get_named_property("confirm")?;
        confirm.apply(ui, FnArgs::from((title, body, options)))
    }

    /// Bind a confirmation and its arguments for later presentation on the current host.
    ///
    /// # Errors
    /// Returns an error when Pi's confirmation callback cannot be bound.
    pub fn prepare_confirmation(
        ui: Object,
        title: String,
        body: String,
        options: Object,
    ) -> Result<FunctionRef<(), PromiseRaw<'static, bool>>> {
        let confirm: Function<FnArgs<(String, String, Object)>, PromiseRaw<bool>> =
            ui.get_named_property("confirm")?;
        bind_arguments(&confirm, FnArgs::from((ui, title, body, options)))?.create_ref()
    }

    /// Captures all interactive capabilities when this session supplies a UI.
    ///
    /// `None` means the host has no interactive UI. A partially implemented UI
    /// is invalid and returns a typed capability error rather than silently
    /// degrading a permission prompt.
    ///
    /// # Errors
    /// An interactive UI is present but does not provide the required callbacks.
    pub fn from_session(session_context: &Object) -> Result<Option<Self>> {
        if !session_context
            .get_named_property::<bool>("hasUI")
            .unwrap_or(false)
        {
            return Ok(None);
        }
        let ui: Object = match session_context.get_named_property("ui") {
            Ok(ui) => ui,
            Err(_) => return Ok(None),
        };
        Ok(Some(Self {
            confirm: bind_required(&ui, "confirm")?,
            custom: bind_required(&ui, "custom")?,
            notify: bind_required(&ui, "notify")?,
            editor_component: bind_required(&ui, "getEditorComponent")?,
        }))
    }

    /// # Errors
    /// Pi cannot invoke its confirmation callback.
    pub fn confirm(
        &self,
        env: &Env,
        title: &str,
        body: &str,
        options: ConfirmOptions,
    ) -> Result<HostConfirmation> {
        self.confirm
            .borrow_back(env)?
            .call((title.to_owned(), body.to_owned(), options))
    }

    /// # Errors
    /// Pi cannot invoke the component factory through its UI.
    pub fn custom(&self, env: &Env, factory: CustomComponentFactory) -> Result<HostCustomPrompt> {
        self.custom.borrow_back(env)?.call(FnArgs::from((factory,)))
    }

    /// Present a component factory created on the current JavaScript thread.
    ///
    /// # Errors
    /// The factory cannot be marshalled or the UI cannot present it.
    pub fn custom_factory<Args, Return>(
        &self,
        env: &Env,
        factory: Function<'_, Args, Return>,
    ) -> Result<HostCustomPrompt>
    where
        Args: napi::bindgen_prelude::JsValuesTupleIntoVec,
        Return: napi::bindgen_prelude::FromNapiValue,
    {
        // Convert through the live environment; the factory is never stored in Rust.
        let mut arguments = Object::new(env)?;
        arguments.set_named_property("factory", factory)?;
        self.custom(env, arguments.get_named_property("factory")?)
    }

    /// # Errors
    /// Pi cannot supply its current editor component.
    pub fn editor_component(&self, env: &Env) -> Result<HostEditorComponent> {
        self.editor_component.borrow_back(env)?.call(())
    }

    /// # Errors
    /// Pi cannot display the notification.
    pub fn notify(&self, env: &Env, message: &str, level: &str) -> Result<()> {
        self.notify
            .borrow_back(env)?
            .call(FnArgs::from((message.to_owned(), level.to_owned())))?;
        Ok(())
    }
}

fn bind_required<Args, Return>(
    object: &Object,
    name: &'static str,
) -> Result<FunctionRef<Args, Return>>
where
    Args: napi::bindgen_prelude::JsValuesTupleIntoVec,
    Return: napi::bindgen_prelude::FromNapiValue,
{
    let function: Function<Args, Return> = object
        .get_named_property(name)
        .map_err(|_| napi::Error::from_reason(UiError::CapabilityUnavailable(name).to_string()))?;
    function.bind(*object)?.create_ref()
}
