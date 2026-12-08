//! Preserve JavaScript argument semantics when the legacy `RegExp` fallback is needed.

use napi::bindgen_prelude::{Function, JsObjectValue, Object, Unknown};
use napi::{Env, JsValue, Result, ValueType};
use pi_api::JsRegExp;
use std::collections::HashMap;

pub(super) struct LegacyInput<'env> {
    arguments: Object<'env>,
    stringify: Function<'env, Unknown<'env>, Option<String>>,
}

impl<'env> LegacyInput<'env> {
    pub(super) fn write_path(env: &'env Env, path: &str) -> Result<Self> {
        let mut arguments = Object::new(env)?;
        arguments.set("path", path)?;
        Self::new(env, arguments)
    }

    pub(super) fn new(env: &'env Env, arguments: Object<'env>) -> Result<Self> {
        let json: Object = env.get_global()?.get_named_property("JSON")?;
        Ok(Self {
            arguments,
            stringify: json.get_named_property("stringify")?,
        })
    }

    pub(super) fn matches_rule(
        &self,
        rule: &HashMap<String, String>,
        engine: &JsRegExp,
    ) -> Result<bool> {
        for (field, pattern) in rule {
            let Some(value) = self.field_value(field)? else {
                return Ok(false);
            };
            let text = self.pattern_value(value)?;
            if !engine.is_match(pattern, &text)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn field_value(&self, field: &str) -> Result<Option<Unknown<'env>>> {
        let mut value = self.arguments.to_unknown();
        for component in field.split('.') {
            if value.get_type()? != ValueType::Object || value.is_array()? {
                return Ok(None);
            }
            // The legacy field lookup uses `in`, which includes inherited properties.
            let Some(property) = value.coerce_to_object()?.get::<Unknown>(component)? else {
                return Ok(None);
            };
            value = property;
        }
        Ok(Some(value))
    }

    fn pattern_value(&self, value: Unknown<'env>) -> Result<String> {
        match value.get_type()? {
            ValueType::String | ValueType::Null | ValueType::Number | ValueType::Boolean => {
                value.coerce_to_string()?.into_utf8()?.into_owned()
            }
            // RegExp.test coerces the undefined result of JSON.stringify(function) to a string.
            _ => Ok(self
                .stringify
                .call(value)?
                .unwrap_or_else(|| "undefined".to_owned())),
        }
    }
}
