//! Pi's textual diff and display formatting, without permission policy.

use napi::bindgen_prelude::{FnArgs, Function, FunctionRef, JsObjectValue, Object};
use napi::{Env, Result};

type DiffInput = FnArgs<(String, String, u32)>;
type RenderInput = FnArgs<(String, String)>;

pub struct TextDiff {
    generate: FunctionRef<DiffInput, String>,
    render: FunctionRef<RenderInput, String>,
}

impl TextDiff {
    /// # Errors
    /// The supplied diff capability is present but cannot be bound.
    pub fn from_bridge(bridge: &Object) -> Result<Option<Self>> {
        let Some(source) = bridge.get::<Object>("diffPreview")? else {
            return Ok(None);
        };
        let generate: Function<DiffInput, String> = source.get_named_property("generate")?;
        let render: Function<RenderInput, String> = source.get_named_property("render")?;
        Ok(Some(Self {
            generate: generate.bind(source)?.create_ref()?,
            render: render.bind(source)?.create_ref()?,
        }))
    }

    /// # Errors
    /// The Pi diff operation fails.
    pub fn generate(
        &self,
        env: &Env,
        before: String,
        after: &str,
        context_lines: u32,
    ) -> Result<String> {
        self.generate.borrow_back(env)?.call(FnArgs::from((
            before,
            after.to_owned(),
            context_lines,
        )))
    }

    /// # Errors
    /// Pi cannot format the diff for this path.
    pub fn render(&self, env: &Env, diff: String, path: &str) -> Result<String> {
        self.render
            .borrow_back(env)?
            .call(FnArgs::from((diff, path.to_owned())))
    }
}
