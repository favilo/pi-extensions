pub(crate) mod editor;
pub(crate) mod preview;

use napi::Result;
use napi::bindgen_prelude::{Object, PromiseRaw, Unknown};
use pi_api::Ui;

pub(crate) fn confirm(
    ui: Object,
    title: String,
    body: String,
    options: Object,
) -> Result<PromiseRaw<'static, crate::PromptQueueDecision>> {
    use crate::PromptQueueDecision::{Allow, Deny};
    Ui::request_confirmation(ui, title, body, options)?
        .then(|settled| Ok(if settled.value { Allow } else { Deny }))?
        .catch(|_: napi::bindgen_prelude::CallbackContext<Unknown>| Ok(Deny))
}
