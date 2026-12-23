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
    ) -> Result<PendingPrompt<bool>> {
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
        )
    }
}

#[derive(Clone, Copy)]
pub(crate) enum CancellationCause {
    ParentSignalAborted,
    InvalidParentSignal,
    UnverifiedSettlement,
    PresenterCancelled,
    SessionClosed,
}

impl CancellationCause {
    pub(crate) fn audit_reason(self) -> &'static str {
        match self {
            Self::ParentSignalAborted => "parent_signal_aborted",
            Self::InvalidParentSignal => "invalid_parent_signal",
            Self::UnverifiedSettlement => "unverified_settlement",
            Self::PresenterCancelled => "presenter_cancelled",
            Self::SessionClosed => "session_closed",
        }
    }
}

pub(crate) struct PendingPrompt<T: FromNapiValue + 'static> {
    pub(crate) result: PromiseRaw<'static, Option<T>>,
    // Keep the classified cause on the Rust side of the JS promise boundary.
    pub(crate) cancellation: Rc<Cell<Option<CancellationCause>>>,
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
    ) -> Result<PendingPrompt<T>> {
        let cancellation = Rc::new(Cell::new(None));
        if parent.as_ref().map(aborted).transpose()?.unwrap_or(false) {
            cancellation.set(Some(CancellationCause::ParentSignalAborted));
            return Ok(PendingPrompt {
                result: PromiseRaw::resolve(env, None)?,
                cancellation,
            });
        }
        let dialog = Controller::new(env)?;
        let listener = parent.map(|_| Controller::new(env)).transpose()?;
        let render = prepare(dialog.signal)?;
        let call_id = self.tool_call_id.into_string();
        let expected = call_id.clone();
        let skip = Rc::clone(&cancellation);
        let outcome = Rc::new(RefCell::new(None));
        let presented = Rc::clone(&outcome);
        let resolution_for = Rc::new(resolution_for);
        let resolve_presented = Rc::clone(&resolution_for);
        let present: Function<String, PromiseRaw<PromptQueueResolution>> = env
            .create_function_from_closure("presentQueuedPermission", move |ctx| {
                let id: String = ctx.get(0)?;
                if !is_active() || skip.get().is_some() || id != expected {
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
            bind_parent_abort(
                *env,
                parent,
                listener.signal,
                handle,
                &cancellation,
                &dialog.abort,
            )?;
        }
        value.set_named_property("queued", queued)?;
        let queued: PromiseRaw<PromptQueueResponse> = value.get_named_property("queued")?;
        let stop_listening = listener.map(|controller| controller.abort);
        let abort = dialog.abort;
        let settled = Rc::clone(&cancellation);
        let result = queued.then(move |reply| {
            if let Some(stop) = stop_listening {
                stop.borrow_back(&reply.env)?.call(())?;
            }
            if settled.get().is_some() || !reply.value.ok || reply.value.tool_call_id != call_id {
                settled.set(Some(
                    settled
                        .get()
                        .unwrap_or(CancellationCause::UnverifiedSettlement),
                ));
                abort.borrow_back(&reply.env)?.call(())?;
                return Ok(None);
            }
            let verified = outcome.take().filter(|outcome| {
                let resolution = resolution_for(outcome);
                reply.value.decision == resolution.decision
                    && reply.value.steering == resolution.steering
            });
            if verified.is_none() {
                settled.set(Some(CancellationCause::UnverifiedSettlement));
            }
            Ok(verified)
        })?;
        Ok(PendingPrompt {
            result,
            cancellation,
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

fn bind_parent_abort(
    env: Env,
    parent: Object,
    listener_signal: Object,
    handle: PromptHandle,
    cancellation: &Rc<Cell<Option<CancellationCause>>>,
    abort: &Rc<FunctionRef<(), ()>>,
) -> Result<()> {
    let observed = Rc::clone(cancellation);
    let dialog = Rc::clone(abort);
    let attach = (|| {
        let listener: Function<(), ()> =
            env.create_function_from_closure("cancelPermissionConfirmation", move |ctx| {
                observed.set(Some(CancellationCause::ParentSignalAborted));
                let _ = dialog.borrow_back(ctx.env).and_then(|abort| abort.call(()));
                handle.cancel(*ctx.env)
            })?;
        let mut options = options(&env, listener_signal)?;
        options.set_named_property("once", true)?;
        let add: AddAbortListener<'_> = parent.get_named_property("addEventListener")?;
        add.apply(parent, FnArgs::from(("abort", listener, options)))
    })();
    // The signal can become aborted between the initial check and attachment.
    let cause = match (attach, aborted(&parent)) {
        (_, Ok(true)) => CancellationCause::ParentSignalAborted,
        (Ok(()), Ok(false)) => return Ok(()),
        _ => CancellationCause::InvalidParentSignal,
    };
    cancellation.set(Some(cancellation.get().unwrap_or(cause)));
    let _ = abort.borrow_back(&env).and_then(|abort| abort.call(()));
    handle.cancel(env)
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
