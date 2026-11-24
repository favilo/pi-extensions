use napi::bindgen_prelude::{
    FnArgs, Function, FunctionRef, JsObjectValue, Object, PromiseRaw, Unknown,
};
use napi::{Env, Result};

/// Host operation that suspends Pi's TUI and launches an editor on its terminal.
pub struct ExternalEditor {
    launch: FunctionRef<FnArgs<(Unknown<'static>, String)>, PromiseRaw<'static, bool>>,
}

impl ExternalEditor {
    pub fn new(capabilities: &Object) -> Result<Self> {
        let launch: Function<FnArgs<(Unknown<'static>, String)>, PromiseRaw<'static, bool>> =
            capabilities.get_named_property("launchExternalEditor")?;
        Ok(Self {
            launch: launch.bind(*capabilities)?.create_ref()?,
        })
    }

    pub fn launch(
        &self,
        env: &Env,
        tui: Unknown<'static>,
        path: String,
    ) -> Result<PromiseRaw<'static, bool>> {
        self.launch
            .borrow_back(env)?
            .call(FnArgs::from((tui, path)))
    }
}
