use crate::contract::{NativeOperation, NativeRegistrationRequest, NativeRegistrationResponse};
use crate::tool_call::{ResultState, ToolCallId};
use crate::{CONTRACT_VERSION, validate_nonce};
use napi::bindgen_prelude::{Either, FnArgs, Function, JsObjectValue, Object, PromiseRaw, Unknown};
use napi::{Env, Error, JsValue, Result};
use parking_lot::Mutex;
use pi_api::{Bridge, NodeHost, OnCallback, ScopedPi};
use std::{rc::Rc, sync::Arc};

pub struct RegistrationBridge<'env> {
    bridge: Bridge<'env>,
    registrations: Vec<String>,
}

impl<'env> RegistrationBridge<'env> {
    pub fn new(env: &'env Env, pi: pi_api::Pi, bridge: Option<Object<'env>>) -> Result<Self> {
        Ok(Self {
            bridge: Bridge::new(env, pi, bridge)?,
            registrations: Vec::new(),
        })
    }

    pub fn registrations(self) -> Vec<String> {
        self.registrations
    }

    pub fn register_tool_call(
        &mut self,
        is_active: impl Fn() -> bool + Clone + 'static,
    ) -> Result<()> {
        let source = self
            .bridge
            .source()
            .ok_or_else(|| Error::from_reason("authorizeToolCall bridge is unavailable"))?;
        let callback = source.get_named_property::<Function<FnArgs<(Unknown<'static>, Unknown<'static>)>, Unknown<'static>>>("authorizeToolCall")?.create_ref()?;
        let handler = self.bridge.env().create_function_from_closure(
            "rustToolPermissionsCall",
            move |ctx| {
                if !is_active() {
                    let mut denied = Object::new(ctx.env)?;
                    denied.set_named_property("block", true)?;
                    denied.set_named_property("reason", "Permission session is closed.")?;
                    return PromiseRaw::resolve(ctx.env, Either::<Object, Unknown>::A(denied));
                }
                let event: Object = ctx.get(0)?;
                let valid_name = event
                    .get_named_property::<String>("toolName")
                    .is_ok_and(|name| !name.is_empty());
                if !valid_name {
                    let mut denied = Object::new(ctx.env)?;
                    denied.set_named_property("block", true)?;
                    denied.set_named_property("reason", "Invalid tool call.")?;
                    return PromiseRaw::resolve(ctx.env, Either::<Object, Unknown>::A(denied));
                }
                let context: Unknown = ctx.get(1)?;
                let result = callback
                    .borrow_back(ctx.env)?
                    .call(FnArgs::from((event.to_unknown(), context)))?;
                let active = is_active.clone();
                let promise = PromiseRaw::resolve(ctx.env, result)?.then(move |settled| {
                    if active() {
                        Ok(Either::B(settled.value))
                    } else {
                        let mut denied = Object::new(&settled.env)?;
                        denied.set_named_property("block", true)?;
                        denied.set_named_property("reason", "Permission session is closed.")?;
                        Ok(Either::A(denied))
                    }
                })?;
                Ok(promise)
            },
        )?;
        self.bridge
            .pi()
            .on(self.bridge.env(), OnCallback::ToolCall, handler)?;
        self.record(true, "tool_call")
    }

    fn bind_steering_input(
        &self,
        is_active: impl Fn() -> bool + Clone + 'static,
        state: &Arc<Mutex<ResultState>>,
    ) -> Result<()> {
        let Some(mut source) = self.bridge.source() else {
            return Ok(());
        };
        if source
            .get_named_property::<Function<FnArgs<(String, String)>, bool>>("recordSteering")
            .is_err()
        {
            return Ok(());
        }
        let record_state = state.clone();
        let active = is_active.clone();
        // TODO: Remove this TypeScript capability after the prompt UI moves to Rust.
        let record: Function<FnArgs<(String, String)>, bool> = self
            .bridge
            .env()
            .create_function_from_closure("recordSteering", move |ctx| {
                if !active() {
                    record_state.lock().clear_on_session_shutdown();
                    return Ok(false);
                }
                let id: String = ctx.get(0)?;
                let text: String = ctx.get(1)?;
                let id = ToolCallId::parse(&id).map_err(|e| Error::from_reason(e.to_string()))?;
                record_state.lock().record_steering(id, text);
                Ok(true)
            })?;
        source.set_named_property("recordSteering", record)?;
        // TODO: Remove this cancellation capability when prompt ownership moves to Rust.
        let discard_state = state.clone();
        let discard: Function<String, bool> =
            self.bridge
                .env()
                .create_function_from_closure("discardSteering", move |ctx| {
                    let id: String = ctx.get(0)?;
                    let id = ToolCallId::parse(&id)
                        .map_err(|error| Error::from_reason(error.to_string()))?;
                    Ok(discard_state.lock().take_steering(&id).is_some())
                })?;
        source.set_named_property("discardSteering", discard)
    }

    fn register_tool_result(
        &mut self,
        is_active: impl Fn() -> bool + Clone + 'static,
        state: Arc<Mutex<ResultState>>,
    ) -> Result<()> {
        self.bind_steering_input(is_active.clone(), &state)?;
        let handler = self.bridge.env().create_function_from_closure("toolPermissionsResult", move |ctx| {
            if !is_active() { state.lock().clear_on_session_shutdown(); return Ok(Either::B(())); }
            let event: Object = ctx.get(0)?;
            let Ok(id) = event.get_named_property::<String>("toolCallId") else {
                return Ok(Either::B(()));
            };
            let Ok(id) = ToolCallId::parse(&id) else {
                return Ok(Either::B(()));
            };
            let Some(steering) = state.lock().take_steering(&id) else {
                return Ok(Either::B(()));
            };
            let mut content: Vec<Unknown> = event.get_named_property("content")?;
            let mut annotation = Object::new(ctx.env)?;
            annotation.set_named_property("type", "text")?;
            annotation.set_named_property("text", format!("\n\n<user-steering source=\"permission-prompt\">\n{steering}\n</user-steering>"))?;
            content.push(annotation.to_unknown());
            let mut result = Object::new(ctx.env)?;
            result.set_named_property("content", content)?;
            Ok(Either::A(result.to_unknown()))
        })?;
        self.bridge
            .pi()
            .on(self.bridge.env(), OnCallback::ToolResult, handler)?;
        self.record(true, "tool_result")
    }

    fn record(&mut self, registered: bool, label: &str) -> Result<()> {
        if registered {
            self.registrations.push(label.to_owned());
        }
        Ok(())
    }
}

pub fn register_callbacks(
    env: &Env,
    request: NativeRegistrationRequest,
    pi: pi_api::Pi,
    bridge: Option<Object>,
    node_host: Object,
) -> Result<NativeRegistrationResponse> {
    if request.version != CONTRACT_VERSION || request.operation != "register_callbacks" {
        return Err(Error::from_reason("incompatible registration request"));
    }
    validate_nonce(&request.nonce)?;

    let node = Rc::new(NodeHost::from_host(&node_host)?);
    let mut bridge = RegistrationBridge::new(env, pi, bridge)?;
    let result_state = Arc::new(Mutex::new(ResultState::default()));
    let scoped_pi = ScopedPi::new(env, bridge.bridge.pi())?;
    crate::interactive::editor::register(&scoped_pi, bridge.bridge.source(), Rc::clone(&node))?;
    scoped_pi.register_callback(crate::sample_callback::SampleCommand)?;
    let active_token = scoped_pi.is_active_check();
    let cleanup_state = result_state.clone();
    scoped_pi.on_close(move || cleanup_state.lock().clear_on_session_shutdown())?;
    let shutdown = env.create_function_from_closure("closeNativePromptQueue", move |ctx| {
        let context: Object = ctx.get(1)?;
        let session_id = context
            .get_named_property::<String>("sessionId")
            .unwrap_or_default();
        Ok(crate::prompt::close(ctx.env, &session_id)?.to_unknown())
    })?;
    scoped_pi.on_shutdown(&shutdown)?;
    let previews = crate::interactive::preview::register(
        &scoped_pi,
        bridge.bridge.pi(),
        bridge.bridge.source(),
    )?;
    let preview_registered = previews.is_some();
    let startup = env.create_function_from_closure("toolPermissionsSessionStart", move |ctx| {
        let context: Object = ctx.get(1)?;
        if let Some(previews) = &previews {
            previews.bind_context(&context);
        }
        crate::lifecycle_callbacks::notify_session_start(ctx.env, &context, &node)?;
        Ok(Object::new(ctx.env)?.to_unknown())
    })?;
    scoped_pi.on(OnCallback::SessionStart, startup)?;
    bridge.registrations.push("session_start".to_owned());
    bridge.register_tool_call(active_token.clone())?;
    bridge.register_tool_result(active_token, result_state)?;
    bridge.registrations.push("session_shutdown".to_owned());
    bridge.registrations.push("command:permissions".to_owned());
    bridge.record(preview_registered, "entry_renderer:permission-preview")?;

    Ok(NativeRegistrationResponse {
        version: CONTRACT_VERSION,
        operation: NativeOperation::RegisterCallbacks,
        ok: true,
        nonce: request.nonce,
        registrations: bridge.registrations(),
    })
}
