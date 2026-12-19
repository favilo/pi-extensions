//! Dispatch registered permission presenters through the shared session queue.

use super::queue::{self, PromptHandle};
use crate::CONTRACT_VERSION;
use crate::contract::{
    PromptQueueDecision, PromptQueueRequest, PromptQueueResolution, PromptQueueResponse,
};
use crate::tool_call::ToolCallId;
use napi::bindgen_prelude::{
    FnArgs, FromNapiValue, Function, FunctionRef, JsObjectValue, Object, Promise, PromiseRaw,
    ToNapiValue,
};
use napi::{Env, JsValue, Result};
use pi_api::Ui;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

pub(crate) struct QueuedConfirmation {
    pub session_id: String,
    pub tool_call_id: ToolCallId,
    pub title: String,
    pub body: String,
}

impl QueuedConfirmation {
    pub(crate) fn present(
        self,
        env: Env,
        ui: Object,
        parent: Option<Object>,
        is_active: impl Fn() -> bool + 'static,
    ) -> Result<PromiseRaw<'static, Option<PromptQueueDecision>>> {
        let call_id = self.tool_call_id.clone().into_string();
        let body = format!(
            "Tool call: {}\n\n{}",
            serde_json::Value::String(call_id),
            self.body
        );
        QueuedPrompt {
            session_id: self.session_id,
            tool_call_id: self.tool_call_id,
        }
        .present(
            &env,
            parent,
            is_active,
            |signal| Ui::prepare_confirmation(ui, self.title, body, options(&env, signal)?),
            |allow| resolution(*allow),
        )?
        .then(|reply| Ok(reply.value.map(|allow| resolution(allow).decision)))
    }
}

pub(crate) struct QueuedPrompt {
    pub session_id: String,
    pub tool_call_id: ToolCallId,
}

impl QueuedPrompt {
    pub(crate) fn present<'env, T: FromNapiValue + ToNapiValue + 'static>(
        self,
        env: &'env Env,
        parent: Option<Object>,
        is_active: impl Fn() -> bool + 'static,
        prepare: impl FnOnce(Object<'env>) -> Result<FunctionRef<(), PromiseRaw<'static, T>>>,
        resolution_for: impl Fn(&T) -> PromptQueueResolution + 'static,
    ) -> Result<PromiseRaw<'static, Option<T>>> {
        if parent.as_ref().map(aborted).transpose()?.unwrap_or(false) {
            return PromiseRaw::resolve(env, None);
        }
        let dialog = Controller::new(env)?;
        let listener = parent.map(|_| Controller::new(env)).transpose()?;
        let render = prepare(dialog.signal)?;
        let call_id = self.tool_call_id.into_string();
        let expected = call_id.clone();
        let cancelled = Rc::new(Cell::new(false));
        let skip = Rc::clone(&cancelled);
        let outcome = Rc::new(RefCell::new(None));
        let presented = Rc::clone(&outcome);
        let resolution_for = Rc::new(resolution_for);
        let resolve_presented = Rc::clone(&resolution_for);
        let present: Function<String, PromiseRaw<PromptQueueResolution>> = env
            .create_function_from_closure("presentQueuedPermission", move |ctx| {
                let id: String = ctx.get(0)?;
                if !is_active() || skip.get() || id != expected {
                    return PromiseRaw::resolve(ctx.env, resolution(false));
                }
                let presented = Rc::clone(&presented);
                let resolve_presented = Rc::clone(&resolve_presented);
                render.borrow_back(ctx.env)?.call(())?.then(move |reply| {
                    let resolution = resolve_presented(&reply.value);
                    presented.replace(Some(reply.value));
                    Ok(resolution)
                })
            })?;
        // The queue awaits the same promise through N-API's future adapter.
        let mut value = Object::new(env)?;
        value.set_named_property("present", present)?;
        let present: Function<String, Promise<PromptQueueResolution>> =
            value.get_named_property("present")?;
        let (queued, handle) = queue::submit(
            env,
            PromptQueueRequest {
                version: CONTRACT_VERSION,
                operation: "prompt_queue".into(),
                nonce: "queued-permission-review".into(),
                tool_call_id: call_id.clone(),
                session_id: Some(self.session_id),
            },
            &present,
        )?;
        if let (Some(parent), Some(listener)) = (parent, &listener) {
            let attach = attach_abort(
                *env,
                parent,
                listener.signal,
                handle,
                Rc::clone(&cancelled),
                Rc::clone(&dialog.abort),
            );
            if !matches!(attach, Ok(())) || !matches!(aborted(&parent), Ok(false)) {
                cancelled.set(true);
                let _ = dialog
                    .abort
                    .borrow_back(env)
                    .and_then(|abort| abort.call(()));
                handle.cancel(*env)?;
            }
        }
        value.set_named_property("queued", queued)?;
        let queued: PromiseRaw<PromptQueueResponse> = value.get_named_property("queued")?;
        let stop_listening = listener.map(|controller| controller.abort);
        let abort = dialog.abort;
        queued.then(move |reply| {
            if let Some(stop) = stop_listening {
                stop.borrow_back(&reply.env)?.call(())?;
            }
            if cancelled.get() || !reply.value.ok || reply.value.tool_call_id != call_id {
                abort.borrow_back(&reply.env)?.call(())?;
                return Ok(None);
            }
            Ok(outcome.take().filter(|outcome| {
                let resolution = resolution_for(outcome);
                reply.value.decision == resolution.decision
                    && reply.value.steering == resolution.steering
            }))
        })
    }
}

struct Controller<'env> {
    signal: Object<'env>,
    abort: Rc<FunctionRef<(), ()>>,
}

impl<'env> Controller<'env> {
    fn new(env: &'env Env) -> Result<Self> {
        let global = env.get_global()?;
        let constructor: Function<(), Object> = global.get_named_property("AbortController")?;
        let controller = constructor.new_instance(())?.coerce_to_object()?;
        let abort: Function<(), ()> = controller.get_named_property("abort")?;
        Ok(Self {
            signal: controller.get_named_property("signal")?,
            abort: Rc::new(abort.bind(controller)?.create_ref()?),
        })
    }
}

fn options<'env>(env: &'env Env, signal: Object<'env>) -> Result<Object<'env>> {
    let mut options = Object::new(env)?;
    options.set_named_property("signal", signal)?;
    Ok(options)
}

fn aborted(signal: &Object) -> Result<bool> {
    signal.get_named_property("aborted")
}

type AddAbortListener<'env> =
    Function<'env, FnArgs<(&'static str, Function<'env, (), ()>, Object<'env>)>, ()>;

fn attach_abort(
    env: Env,
    parent: Object,
    listener_signal: Object,
    handle: PromptHandle,
    cancelled: Rc<Cell<bool>>,
    abort: Rc<FunctionRef<(), ()>>,
) -> Result<()> {
    let listener: Function<(), ()> =
        env.create_function_from_closure("cancelPermissionConfirmation", move |ctx| {
            cancelled.set(true);
            let _ = abort.borrow_back(ctx.env).and_then(|abort| abort.call(()));
            handle.cancel(*ctx.env)
        })?;
    let mut options = options(&env, listener_signal)?;
    options.set_named_property("once", true)?;
    let add: AddAbortListener<'_> = parent.get_named_property("addEventListener")?;
    add.apply(parent, FnArgs::from(("abort", listener, options)))
}

fn resolution(allow: bool) -> PromptQueueResolution {
    PromptQueueResolution {
        decision: if allow {
            PromptQueueDecision::Allow
        } else {
            PromptQueueDecision::Deny
        },
        steering: None,
    }
}
