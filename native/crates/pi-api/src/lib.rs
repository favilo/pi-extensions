//! Typed calls into the JavaScript host.
//!
//! `ExtensionAPI` methods hide property lookup and `.call`. Narrow host
//! callbacks, such as path canonicalization, live here too.

mod bridge;
mod edit_engine;
mod editor_host;
mod node_host;
mod on_callback;
mod path_host;
mod project_config;
mod regexp;
mod session_scope;
mod text_diff;
mod ui_host;

pub use bridge::{Bridge, CallbackPresence};
pub use edit_engine::{EditContents, EditDryRun, EditEngine, EditPair};
pub use editor_host::ExternalEditor;
pub use node_host::{NodeFileSystem, NodeHost};
pub use on_callback::OnCallback;
pub use path_host::{NodePathHost, PathHost};
pub use project_config::{ProjectConfig, ProjectTrustEntry};
pub use regexp::JsRegExp;
pub use session_scope::{Callback, ScopedPi};
pub use text_diff::TextDiff;
pub use ui_host::{TextRenderer, ThemeText, ToolExpansion, Ui};

use napi::bindgen_prelude::{
    FnArgs, FromNapiValue, Function, FunctionRef, JsObjectValue, JsValue, JsValuesTupleIntoVec,
    Object, TypeName, Unknown, ValidateNapiValue,
};
use napi::{Env, Error, Result};

/// Bind a JavaScript function's receiver and leading arguments. The first
/// entry in `bind_args` is the receiver; the rest are passed to the function.
///
/// # Errors
/// JavaScript function lookup or binding failed.
pub fn bind_arguments<'env, Original, Bound, Remaining, Output>(
    function: &Function<'env, Original, Output>,
    bind_args: Bound,
) -> Result<Function<'env, Remaining, Output>>
where
    Original: JsValuesTupleIntoVec,
    Bound: JsValuesTupleIntoVec,
    Remaining: JsValuesTupleIntoVec,
{
    let bind: Function<Bound, Function<'env, Remaining, Output>> =
        function.get_named_property("bind")?;
    bind.apply(function.to_unknown(), bind_args)
}

type PiFunction = FunctionRef<FnArgs<(String, Unknown<'static>)>, ()>;
type ExecArgs = FnArgs<(String, Vec<String>)>;
type PiExec = FunctionRef<ExecArgs, Unknown<'static>>;

#[napi_derive::napi(object)]
struct RegisteredTool {
    pub name: String,
}

#[derive(Clone, Default)]
pub struct ToolCatalog(Option<std::rc::Rc<FunctionRef<(), Vec<RegisteredTool>>>>);

impl ToolCatalog {
    /// # Errors
    /// Pi's tool catalog cannot be retrieved.
    pub fn contains(&self, env: &Env, name: &str) -> Result<Option<bool>> {
        self.0
            .as_ref()
            .map(|method| {
                Ok(method
                    .borrow_back(env)?
                    .call(())?
                    .iter()
                    .any(|tool| tool.name == name))
            })
            .transpose()
    }
}

/// Bound Pi methods, invoked only with a live environment on its JS thread.
pub struct Pi {
    on: PiFunction,
    register_command: PiFunction,
    register_entry_renderer: PiFunction,
    exec: Option<PiExec>,
    catalog: ToolCatalog,
}

impl TypeName for Pi {
    fn type_name() -> &'static str {
        "Pi"
    }
    fn value_type() -> napi::ValueType {
        napi::ValueType::Object
    }
}

impl ValidateNapiValue for Pi {}

impl FromNapiValue for Pi {
    unsafe fn from_napi_value(
        env: napi::sys::napi_env,
        value: napi::sys::napi_value,
    ) -> Result<Self> {
        // SAFETY: N-API supplies the live environment and value for this synchronous invocation.
        let object = unsafe { Object::from_napi_value(env, value)? };
        let bound = |name: &str| -> Result<PiFunction> {
            let method: Function<FnArgs<(String, Unknown<'static>)>, ()> = function(&object, name)?;
            method.bind(object)?.create_ref()
        };
        Ok(Self {
            on: bound("on")?,
            register_command: bound("registerCommand")?,
            register_entry_renderer: bound("registerEntryRenderer")?,
            catalog: ToolCatalog(
                object
                    .get::<Function<(), Vec<RegisteredTool>>>("getAllTools")?
                    .map(|method| {
                        method
                            .bind(object)
                            .and_then(|bound| bound.create_ref())
                            .map(std::rc::Rc::new)
                    })
                    .transpose()?,
            ),
            exec: object
                .get_named_property::<Function<ExecArgs, Unknown<'static>>>("exec")
                .ok()
                .map(|method| method.bind(object).and_then(|bound| bound.create_ref()))
                .transpose()?,
        })
    }
}

impl Pi {
    #[must_use]
    pub fn tool_catalog(&self) -> ToolCatalog {
        self.catalog.clone()
    }

    /// # Errors
    /// Pi does not expose `exec`, or the call cannot start execution.
    pub fn exec(&self, env: &Env, command: String, args: Vec<String>) -> Result<Unknown<'static>> {
        let exec = self
            .exec
            .as_ref()
            .ok_or_else(|| Error::from_reason("pi.exec is unavailable"))?;
        exec.borrow_back(env)?.call(FnArgs::from((command, args)))
    }

    /// # Errors
    /// Pi cannot register the event handler.
    pub fn on<'env, Return>(
        &self,
        env: &'env Env,
        event: OnCallback,
        handler: &Function<'env, (), Return>,
    ) -> Result<()>
    where
        Return: FromNapiValue,
    {
        self.on.borrow_back(env)?.call(FnArgs::from((
            event.as_str().to_owned(),
            handler.to_unknown(),
        )))?;
        Ok(())
    }

    /// # Errors
    /// Pi cannot register the command or receive its options.
    pub fn register_command<'env, Args, Return>(
        &self,
        env: &'env Env,
        name: &str,
        description: &str,
        handler: Function<'env, Args, Return>,
    ) -> Result<()>
    where
        Args: napi::bindgen_prelude::JsValuesTupleIntoVec,
        Return: napi::bindgen_prelude::FromNapiValue + napi::bindgen_prelude::ToNapiValue,
    {
        let mut options = Object::new(env)?;
        options.set_named_property("description", description)?;
        options.set_named_property("handler", handler)?;
        self.register_command
            .borrow_back(env)?
            .call(FnArgs::from((name.to_owned(), options.to_unknown())))?;
        Ok(())
    }

    /// # Errors
    /// Pi cannot register the renderer.
    pub fn register_entry_renderer<'env, Return: FromNapiValue>(
        &self,
        env: &'env Env,
        name: &str,
        renderer: &Function<'env, (), Return>,
    ) -> Result<()> {
        self.register_entry_renderer
            .borrow_back(env)?
            .call(FnArgs::from((name.to_owned(), renderer.to_unknown())))?;
        Ok(())
    }
}

fn function<'env, Args, Return>(
    object: &Object<'env>,
    name: &str,
) -> Result<Function<'env, Args, Return>>
where
    Args: napi::bindgen_prelude::JsValuesTupleIntoVec,
    Return: FromNapiValue,
{
    object.get_named_property(name).map_err(|error| {
        Error::from_reason(format!(
            "value is not a Pi extension object: pi.{name} is unavailable: {error}"
        ))
    })
}
