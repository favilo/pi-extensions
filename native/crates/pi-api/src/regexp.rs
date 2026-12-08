//! The host's ECMAScript regular-expression engine, with no permission policy.

use napi::bindgen_prelude::{Function, JsObjectValue, Object};
use napi::{Env, Result};

pub struct JsRegExp<'env> {
    constructor: Function<'env, String, Object<'env>>,
}

impl<'env> JsRegExp<'env> {
    /// Use the ECMAScript engine from the current execution environment.
    ///
    /// # Errors
    /// Returns an error if the host does not provide a `RegExp` constructor.
    pub fn from_env(env: &'env Env) -> Result<Self> {
        Ok(Self {
            constructor: env.get_global()?.get_named_property("RegExp")?,
        })
    }

    /// # Errors
    /// Returns an error if the host cannot compile the pattern.
    pub fn validate(&self, pattern: &str) -> Result<()> {
        self.compile(pattern).map(|_| ())
    }

    /// # Errors
    /// Returns an error if the host cannot compile or test the pattern.
    pub fn is_match(&self, pattern: &str, text: &str) -> Result<bool> {
        let compiled = self.compile(pattern)?;
        let matcher: Function<String, bool> = compiled.get_named_property("test")?;
        matcher.bind(compiled)?.call(text.to_owned())
    }

    fn compile(&self, pattern: &str) -> Result<Object<'env>> {
        // With a string argument, RegExp(pattern) creates a fresh, flagless regex.
        self.constructor.call(pattern.to_owned())
    }
}
