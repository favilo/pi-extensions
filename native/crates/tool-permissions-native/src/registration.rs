use crate::contract::{NativeOperation, NativeRegistrationRequest, NativeRegistrationResponse};
use crate::interactive::preview::SessionPreviews;
use crate::regress_worker::{PolicySource, ScopedPolicyOutcome, WorkerFailure};
use crate::tool_call::{
    AuthorizationRoute, ResultState, ToolCallId, ToolDecision, bash::WorkerBash, custom, export,
    path, review::TuiPresenter,
};
use crate::{CONTRACT_VERSION, validate_nonce};
use napi::bindgen_prelude::{
    CallbackContext, Either, Either3, FnArgs, Function, FunctionRef, JsObjectValue, Object,
    PromiseRaw, Unknown, Utf16String,
};
use napi::{Env, Error, JsValue, Result};
use napi_derive::napi;
use parking_lot::Mutex;
use path::write::{
    Mutation, MutationWorkerStart, PreflightedEdit, WorkerMutation, WorkerMutationTarget,
};
use pi_api::{
    Bridge, EditDryRun, EditEngine, NodeHost, OnCallback, ProjectConfig, ScopedPi, TextDiff,
    ToolCatalog,
};
use std::{cell::Cell, rc::Rc, sync::Arc};

pub struct RegistrationBridge<'env> {
    bridge: Bridge<'env>,
    registrations: Vec<String>,
}

impl<'env> RegistrationBridge<'env> {
    pub fn new(env: &'env Env, pi: pi_api::Pi, bridge: Option<Object<'env>>) -> Self {
        Self {
            bridge: Bridge::new(env, pi, bridge),
            registrations: Vec::new(),
        }
    }

    pub fn registrations(self) -> Vec<String> {
        self.registrations
    }

    pub fn register_tool_call(
        &mut self,
        is_active: impl Fn() -> bool + Clone + 'static,
        project: Option<ProjectConfig>,
        node: Rc<NodeHost>,
        result_state: Arc<Mutex<ResultState>>,
        previews: Option<SessionPreviews>,
    ) -> Result<()> {
        let source = self
            .bridge
            .source()
            .ok_or_else(|| Error::from_reason("authorizeToolCall bridge is unavailable"))?;
        let callback = source
            .get::<Function<AuthorizationArgs, Unknown<'static>>>("authorizeToolCall")?
            .map(|method| method.create_ref())
            .transpose()?;
        let authorization = Rc::new(ToolAuthorization {
            project,
            node,
            tui: TuiPresenter::from_bridge(source, result_state, previews)?,
            diff: TextDiff::from_bridge(&source)?,
            edit: EditEngine::from_bridge(&source)?,
            catalog: self.bridge.pi().tool_catalog(),
            fallback: callback,
            policy_worker: source
                .get::<Function<PolicyWorkerRequest, PolicyWorkerPromise>>("evaluatePolicy")?
                .map(|method| method.create_ref())
                .transpose()?,
            subagent: source
                .get::<Function<AuthorizationArgs, Unknown<'static>>>("authorizeSubagentCall")?
                .map(|method| method.create_ref())
                .transpose()?,
        });
        let handler = self.bridge.env().create_function_from_closure(
            "rustToolPermissionsCall",
            move |ctx| {
                if !is_active() {
                    return PromiseRaw::resolve(
                        ctx.env,
                        Either3::<Object, Unknown, ()>::A(blocked(
                            *ctx.env,
                            "Permission session is closed.",
                        )?),
                    );
                }
                let event: Object = ctx.get(0)?;
                match AuthorizationRoute::classify(&event)
                    .unwrap_or(AuthorizationRoute::InvalidTool)
                {
                    AuthorizationRoute::InvalidTool => {
                        return PromiseRaw::resolve(
                            ctx.env,
                            Either3::A(blocked(*ctx.env, "Invalid tool call.")?),
                        );
                    }
                    AuthorizationRoute::ResultLookup => {
                        let decision = if is_active() {
                            Either3::C(())
                        } else {
                            Either3::A(blocked(*ctx.env, "Permission session is closed.")?)
                        };
                        return PromiseRaw::resolve(ctx.env, decision);
                    }
                    route @ (AuthorizationRoute::ResultExport
                    | AuthorizationRoute::ReadPath(_)
                    | AuthorizationRoute::WritePath
                    | AuthorizationRoute::Bash
                    | AuthorizationRoute::Custom) => {
                        if let Some(decision) = authorization.resolve_tool(
                            *ctx.env,
                            event,
                            ctx.get(1)?,
                            route,
                            is_active.clone(),
                        )? {
                            return Ok(decision);
                        }
                    }
                    AuthorizationRoute::EditPath => {
                        if let Some(decision) = authorization.resolve_edit(
                            *ctx.env,
                            event,
                            ctx.get(1)?,
                            is_active.clone(),
                        )? {
                            return Ok(decision);
                        }
                    }
                    AuthorizationRoute::SubagentAuthorization => {
                        return authorization.delegate_subagent(
                            *ctx.env,
                            event,
                            ctx.get(1)?,
                            is_active.clone(),
                        );
                    }
                }
                authorization.delegate(*ctx.env, event, ctx.get(1)?, is_active.clone())
            },
        )?;
        self.bridge
            .pi()
            .on(self.bridge.env(), OnCallback::ToolCall, &handler)?;
        self.record(true, "tool_call");
        Ok(())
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
            .on(self.bridge.env(), OnCallback::ToolResult, &handler)?;
        self.record(true, "tool_result");
        Ok(())
    }

    fn record(&mut self, registered: bool, label: &str) {
        if registered {
            self.registrations.push(label.to_owned());
        }
    }
}

type ToolCallOutcome = Either3<Object<'static>, Unknown<'static>, ()>;
type PendingToolCall = PromiseRaw<'static, ToolCallOutcome>;
type AuthorizationArgs = FnArgs<(Unknown<'static>, Unknown<'static>)>;
type Authorizer = FunctionRef<AuthorizationArgs, Unknown<'static>>;
#[napi(object, object_from_js = false)]
pub struct PolicyWorkerRequest {
    pub sources: Vec<PolicySource>,
    pub tool: String,
    pub inputs: Vec<Unknown<'static>>,
    pub commands: Vec<Utf16String>,
    pub signal: Option<Object<'static>>,
}

pub(crate) type PolicyWorkerPromise = PromiseRaw<'static, PolicyWorkerReply>;

#[napi(object)]
pub struct PolicyWorkerReply {
    pub outcomes: Option<Vec<ScopedPolicyOutcome>>,
    pub failure: Option<WorkerFailure>,
}

enum WorkerRoute {
    Bash(WorkerBash),
    Custom(custom::WorkerPolicy),
    Read(path::read::WorkerRead),
    Mutation(WorkerMutation),
    Export(export::WorkerExport),
}

enum WorkerTarget {
    Registered(AuthorizationRoute),
    Mutation(WorkerMutationTarget),
}

enum PreparedPolicyWork {
    Worker {
        route: WorkerRoute,
        request: PolicyWorkerRequest,
    },
    Immediate(ToolDecision),
}

fn single_worker_outcome(
    result: std::result::Result<&[ScopedPolicyOutcome], WorkerFailure>,
) -> std::result::Result<&ScopedPolicyOutcome, WorkerFailure> {
    match result? {
        [outcome] => Ok(outcome),
        _ => Err(WorkerFailure::Unavailable),
    }
}

struct ToolAuthorization {
    project: Option<ProjectConfig>,
    node: Rc<NodeHost>,
    tui: Option<TuiPresenter>,
    diff: Option<TextDiff>,
    edit: Option<EditEngine>,
    catalog: ToolCatalog,
    fallback: Option<Authorizer>,
    policy_worker: Option<FunctionRef<PolicyWorkerRequest, PolicyWorkerPromise>>,
    subagent: Option<Authorizer>,
}

impl ToolAuthorization {
    fn delegate(
        &self,
        env: Env,
        event: Object<'static>,
        context: Unknown<'static>,
        active: impl Fn() -> bool + 'static,
    ) -> Result<PendingToolCall> {
        if !active() {
            return closed_session(env);
        }
        let Some(callback) = &self.fallback else {
            return PromiseRaw::resolve(
                &env,
                Either3::A(blocked(env, "Permission compatibility is unavailable.")?),
            );
        };
        Self::invoke_authorizer(callback, env, event, context, active)
    }

    fn delegate_subagent(
        &self,
        env: Env,
        event: Object<'static>,
        context: Unknown<'static>,
        active: impl Fn() -> bool + 'static,
    ) -> Result<PendingToolCall> {
        let Some(callback) = &self.subagent else {
            return PromiseRaw::resolve(
                &env,
                Either3::A(blocked(env, "Subagent authorization is unavailable.")?),
            );
        };
        Self::invoke_authorizer(callback, env, event, context, active)
    }

    fn invoke_authorizer(
        callback: &Authorizer,
        env: Env,
        event: Object<'static>,
        context: Unknown<'static>,
        active: impl Fn() -> bool + 'static,
    ) -> Result<PendingToolCall> {
        if !active() {
            return closed_session(env);
        }
        let result = callback
            .borrow_back(&env)?
            .call(FnArgs::from((event.to_unknown(), context)))?;
        PromiseRaw::resolve(&env, result)?.then(move |settled| {
            if active() {
                Ok(Either3::B(settled.value))
            } else {
                Ok(Either3::A(blocked(
                    settled.env,
                    "Permission session is closed.",
                )?))
            }
        })
    }

    fn resolve_edit(
        self: &Rc<Self>,
        env: Env,
        event: Object<'static>,
        context: Object<'static>,
        active: impl Fn() -> bool + Clone + 'static,
    ) -> Result<Option<PendingToolCall>> {
        let missing_preflight = || {
            if self.policy_worker.is_some() {
                return PromiseRaw::resolve(
                    &env,
                    Either3::A(blocked(env, path::edit::UNAVAILABLE)?),
                )
                .map(Some);
            }
            Ok(None)
        };
        let (Some(project), Some(engine)) = (&self.project, &self.edit) else {
            return missing_preflight();
        };
        let (destination, pending) =
            match path::edit::start(env, &self.node, project, engine, &event, &context)? {
                path::edit::Preflight::Delegate => return missing_preflight(),
                path::edit::Preflight::Deny(reason) => {
                    return PromiseRaw::resolve(&env, Either3::A(blocked(env, &reason)?)).map(Some);
                }
                path::edit::Preflight::Pending(destination, pending) => (destination, pending),
            };
        let pending = pending.catch(|_: CallbackContext<Unknown>| {
            Ok(EditDryRun::A(path::edit::UNAVAILABLE.into()))
        })?;
        // The bound JS receiver owns the event and context until the promise settles.
        let mut call = Object::new(&env)?;
        call.set_named_property("event", event)?;
        call.set_named_property("context", context)?;
        let authorization = Rc::clone(self);
        let destination = Cell::new(Some(destination));
        let resume = env.create_function_from_closure("authorizePreflightedEdit", move |ctx| {
            let (call, preflight): (Object, EditDryRun) = (ctx.this()?, ctx.get(0)?);
            let event = call.get_named_property("event")?;
            let context: Object = call.get_named_property("context")?;
            let env = *ctx.env;
            if !active() {
                return closed_session(env);
            }
            let (Some(destination), Some(project)) =
                (destination.take(), authorization.project.as_ref())
            else {
                return PromiseRaw::resolve(
                    &env,
                    Either3::A(blocked(env, path::edit::UNAVAILABLE)?),
                );
            };
            let decision = match preflight {
                Either::A(reason) => {
                    path::edit::audit_denial(
                        env,
                        &authorization.node,
                        &destination,
                        &event,
                        &reason,
                    )?;
                    ToolDecision::Deny(reason.into())
                }
                Either::B(contents) if authorization.policy_worker.is_some() => {
                    return authorization.resolve_worker_edit(
                        env,
                        event,
                        context,
                        PreflightedEdit {
                            destination,
                            contents,
                        },
                        active.clone(),
                    );
                }
                Either::B(contents) => path::write::authorize(
                    env,
                    &authorization.node,
                    project,
                    &event,
                    &context,
                    authorization.tui.is_some(),
                    (
                        Mutation::Edit(&destination, contents),
                        authorization.diff.as_ref(),
                    ),
                )?,
            };
            match authorization.present(
                env,
                decision,
                context,
                EDIT_PRESENTATION_ERROR,
                active.clone(),
            )? {
                Some(decision) => Ok(decision),
                None => authorization.delegate(env, event, context.to_unknown(), active.clone()),
            }
        })?;
        let then: Function<Function<EditDryRun, PendingToolCall>, PendingToolCall> =
            pending.get_named_property("then")?;
        let result = then.apply(pending, resume.bind(call)?)?;
        result
            .catch(|error: CallbackContext<Unknown>| {
                Ok(Either3::A(blocked(error.env, path::edit::UNAVAILABLE)?))
            })
            .map(Some)
    }

    fn resolve_worker_edit(
        self: &Rc<Self>,
        env: Env,
        event: Object<'static>,
        context: Object<'static>,
        edit: PreflightedEdit,
        active: impl Fn() -> bool + Clone + 'static,
    ) -> Result<PendingToolCall> {
        let target = WorkerTarget::Mutation(WorkerMutationTarget::Edit(Box::new(edit)));
        self.resolve_with_worker(env, event, context, target, active)
    }

    fn prepare_policy_work(
        &self,
        env: Env,
        project: &ProjectConfig,
        event: &Object<'static>,
        context: &Object<'static>,
        target: WorkerTarget,
    ) -> Result<Option<PreparedPolicyWork>> {
        let mut request = PolicyWorkerRequest {
            sources: Vec::new(),
            tool: event.get_named_property("toolName")?,
            inputs: vec![event.get_named_property("input")?],
            commands: Vec::new(),
            signal: context.get("signal")?,
        };
        let route = match target {
            WorkerTarget::Registered(AuthorizationRoute::Bash) => {
                let Some(mut job) = WorkerBash::prepare(env, &self.node, project, event, context)?
                else {
                    return Ok(None);
                };
                request.sources = job.policy.take_sources();
                request.commands = job.commands;
                WorkerRoute::Bash(job.policy)
            }
            WorkerTarget::Registered(AuthorizationRoute::Custom) => {
                use custom::CustomWorkerStart;
                let mut policy = match custom::WorkerPolicy::prepare(
                    env,
                    &self.node,
                    project,
                    &self.catalog,
                    event,
                    context,
                    self.tui.is_some(),
                )? {
                    CustomWorkerStart::Ready(policy) => policy,
                    CustomWorkerStart::Immediate(decision) => {
                        return Ok(Some(PreparedPolicyWork::Immediate(decision)));
                    }
                };
                request.sources = policy.take_sources();
                WorkerRoute::Custom(policy)
            }
            WorkerTarget::Registered(AuthorizationRoute::ReadPath(tool)) => {
                use path::read::{ReadWorkerStart, WorkerRead};
                let mut prepared =
                    match WorkerRead::prepare(env, &self.node, project, event, context, tool)? {
                        ReadWorkerStart::Ready(prepared) => prepared,
                        ReadWorkerStart::Denied(decision) => {
                            return Ok(Some(PreparedPolicyWork::Immediate(decision)));
                        }
                        ReadWorkerStart::Unsupported => return Ok(None),
                    };
                request.tool = "read".into();
                request.inputs = vec![prepared.arguments];
                request.sources = prepared.policy.take_sources();
                WorkerRoute::Read(prepared.policy)
            }
            WorkerTarget::Registered(AuthorizationRoute::ResultExport) => {
                let mut prepared = match export::WorkerExport::prepare(
                    env, &self.node, project, event, context,
                )? {
                    export::ExportWorkerStart::Ready(prepared) => prepared,
                    export::ExportWorkerStart::Denied(decision) => {
                        return Ok(Some(PreparedPolicyWork::Immediate(decision)));
                    }
                };
                request.tool = "write".into();
                request.inputs = vec![prepared.arguments];
                request.sources = prepared.policy.take_sources();
                WorkerRoute::Export(prepared.policy)
            }
            WorkerTarget::Mutation(mutation) => {
                let mut prepared = match WorkerMutation::prepare(
                    env, &self.node, project, event, context, mutation,
                )? {
                    MutationWorkerStart::Ready(prepared) => prepared,
                    MutationWorkerStart::Denied(decision) => {
                        return Ok(Some(PreparedPolicyWork::Immediate(decision)));
                    }
                    MutationWorkerStart::Unsupported => return Ok(None),
                };
                request.tool = "write".into();
                request.inputs = vec![prepared.arguments];
                request.sources = prepared.policy.take_sources();
                WorkerRoute::Mutation(prepared.policy)
            }
            WorkerTarget::Registered(_) => return Ok(None),
        };
        Ok(Some(PreparedPolicyWork::Worker { route, request }))
    }

    fn resolve_with_worker(
        self: &Rc<Self>,
        env: Env,
        event: Object<'static>,
        context: Object<'static>,
        target: WorkerTarget,
        active: impl Fn() -> bool + Clone + 'static,
    ) -> Result<PendingToolCall> {
        let failed =
            || PromiseRaw::resolve(&env, Either3::A(blocked(env, custom::WORKER_FAILURE)?));
        let (Some(project), Some(worker)) = (&self.project, &self.policy_worker) else {
            return failed();
        };
        let (route, request) =
            match self.prepare_policy_work(env, project, &event, &context, target) {
                Ok(Some(PreparedPolicyWork::Worker { route, request })) => (route, request),
                Ok(Some(PreparedPolicyWork::Immediate(decision))) => {
                    return self
                        .present(env, decision, context, custom::WORKER_FAILURE, active)?
                        .map_or_else(failed, Ok);
                }
                Ok(None) | Err(_) => return failed(),
            };
        let Ok(pending) = worker.borrow_back(&env)?.call(request) else {
            return failed();
        };
        let mut call = Object::new(&env)?;
        call.set_named_property("event", event)?;
        call.set_named_property("context", context)?;
        let authorization = Rc::clone(self);
        let route = Cell::new(Some(route));
        let resume = env.create_function_from_closure("authorizeWorkerPolicy", move |ctx| {
            let env = *ctx.env;
            if !active() {
                return closed_session(env);
            }
            let (call, reply): (Object, PolicyWorkerReply) = (ctx.this()?, ctx.get(0)?);
            let context: Object = call.get_named_property("context")?;
            let event = call.get_named_property("event")?;
            let route = route
                .take()
                .ok_or_else(|| Error::from_reason(custom::WORKER_FAILURE))?;
            let result = match (reply.outcomes.as_deref(), reply.failure) {
                (Some(outcomes), None) => Ok(outcomes),
                (_, failure) => Err(failure.unwrap_or(WorkerFailure::Unavailable)),
            };
            let decision =
                authorization.settle_policy_work(env, &event, &context, route, result)?;
            let pending = authorization.present(
                env,
                decision,
                context,
                custom::WORKER_FAILURE,
                active.clone(),
            )?;
            pending.map_or_else(
                || PromiseRaw::resolve(&env, Either3::A(blocked(env, custom::WORKER_FAILURE)?)),
                Ok,
            )
        })?;
        let pending = pending.catch(|error: CallbackContext<Unknown>| {
            Ok(PolicyWorkerReply {
                outcomes: None,
                failure: Some(WorkerFailure::from_rejection(error.value)),
            })
        })?;
        let then: Function<Function<PolicyWorkerReply, PendingToolCall>, PendingToolCall> =
            pending.get_named_property("then")?;
        let result = then.apply(pending, resume.bind(call)?)?;
        result.catch(|error: CallbackContext<Unknown>| {
            Ok(Either3::A(blocked(error.env, custom::WORKER_FAILURE)?))
        })
    }

    fn settle_policy_work(
        &self,
        env: Env,
        event: &Object,
        context: &Object,
        route: WorkerRoute,
        result: std::result::Result<&[ScopedPolicyOutcome], WorkerFailure>,
    ) -> Result<ToolDecision> {
        let tui = self.tui.is_some();
        let node = &self.node;
        match route {
            WorkerRoute::Bash(policy) => policy.settle(env, node, event, context, result, tui),
            WorkerRoute::Custom(policy) => policy.settle(
                env,
                node,
                event,
                context,
                single_worker_outcome(result),
                tui,
            ),
            WorkerRoute::Read(policy) => {
                let project = self
                    .project
                    .as_ref()
                    .ok_or_else(|| Error::from_reason(custom::WORKER_FAILURE))?;
                policy.settle(
                    path::read::ReadPresentation {
                        env,
                        node,
                        project,
                        event,
                        context,
                        tui_available: tui,
                    },
                    single_worker_outcome(result),
                )
            }
            WorkerRoute::Export(policy) => policy.settle(
                export::ExportPresentation {
                    env,
                    node,
                    event,
                    context,
                    tui_available: tui,
                },
                single_worker_outcome(result),
            ),
            WorkerRoute::Mutation(policy) => policy.settle(
                path::write::MutationPresentation {
                    env,
                    node,
                    event,
                    context,
                    tui_available: tui,
                    formatter: self.diff.as_ref(),
                },
                single_worker_outcome(result),
            ),
        }
    }

    fn resolve_tool(
        self: &Rc<Self>,
        env: Env,
        event: Object<'static>,
        context: Object<'static>,
        route: AuthorizationRoute,
        active: impl Fn() -> bool + Clone + 'static,
    ) -> Result<Option<PendingToolCall>> {
        let worker_target = match route {
            AuthorizationRoute::WritePath => {
                Some(WorkerTarget::Mutation(WorkerMutationTarget::Write))
            }
            AuthorizationRoute::Custom
            | AuthorizationRoute::Bash
            | AuthorizationRoute::ReadPath(_)
            | AuthorizationRoute::ResultExport => Some(WorkerTarget::Registered(route)),
            _ => None,
        };
        if self.policy_worker.is_some()
            && let Some(target) = worker_target
        {
            return self
                .resolve_with_worker(env, event, context, target, active)
                .map(Some);
        }
        let event = &event;
        let Some(project) = &self.project else {
            return Ok(None);
        };
        let tui_available = self.tui.is_some();
        let (decision, presentation_error) = match route {
            AuthorizationRoute::ResultExport => (
                export::authorize(env, &self.node, project, event, &context, tui_available)?,
                "Could not present write permission review.",
            ),
            AuthorizationRoute::ReadPath(tool) => (
                path::read::authorize(
                    env,
                    &self.node,
                    project,
                    event,
                    &context,
                    tui_available,
                    tool,
                )?,
                "Could not present read permission review.",
            ),
            AuthorizationRoute::Bash => (
                crate::tool_call::bash::authorize(
                    env,
                    &self.node,
                    project,
                    event,
                    &context,
                    tui_available,
                )?,
                "Could not present bash permission review.",
            ),
            AuthorizationRoute::Custom => (
                crate::tool_call::custom::authorize(
                    env,
                    &self.node,
                    project,
                    &self.catalog,
                    event,
                    &context,
                    tui_available,
                )?,
                "Could not present tool permission review.",
            ),
            AuthorizationRoute::WritePath => (
                path::write::authorize(
                    env,
                    &self.node,
                    project,
                    event,
                    &context,
                    tui_available,
                    (Mutation::Write, self.diff.as_ref()),
                )?,
                "Could not present write permission review.",
            ),
            _ => return Ok(None),
        };
        self.present(env, decision, context, presentation_error, active)
    }

    fn present(
        &self,
        env: Env,
        decision: ToolDecision,
        context: Object<'static>,
        presentation_error: &'static str,
        active: impl Fn() -> bool + Clone + 'static,
    ) -> Result<Option<PendingToolCall>> {
        match decision {
            ToolDecision::Allow if active() => PromiseRaw::resolve(&env, Either3::C(())).map(Some),
            ToolDecision::Deny(reason) => {
                PromiseRaw::resolve(&env, Either3::A(blocked(env, &reason)?)).map(Some)
            }
            ToolDecision::Rpc(review) if active() => {
                let pending = review.present(env, &context, Rc::clone(&self.node), active.clone());
                finish_tool_review(env, pending, presentation_error, active).map(Some)
            }
            ToolDecision::Tui(review) if active() => {
                let pending = self
                    .tui
                    .as_ref()
                    .ok_or_else(|| Error::from_reason(presentation_error))
                    .and_then(|tui| {
                        tui.present(env, review, context, Rc::clone(&self.node), active.clone())
                    });
                finish_tool_review(env, pending, presentation_error, active).map(Some)
            }
            _ => Ok(None),
        }
    }
}

const EDIT_PRESENTATION_ERROR: &str = "Could not present edit permission review.";

fn closed_session(env: Env) -> Result<PendingToolCall> {
    PromiseRaw::resolve(
        &env,
        Either3::A(blocked(env, "Permission session is closed.")?),
    )
}

fn finish_tool_review(
    env: Env,
    pending: Result<PromiseRaw<'static, Option<String>>>,
    presentation_error: &'static str,
    active: impl Fn() -> bool + 'static,
) -> Result<PromiseRaw<'static, ToolCallOutcome>> {
    let Ok(confirmation) = pending else {
        return PromiseRaw::resolve(&env, Either3::A(blocked(env, presentation_error)?));
    };
    confirmation
        .then(move |reply| -> Result<ToolCallOutcome> {
            if !active() {
                return Ok(Either3::A(blocked(
                    reply.env,
                    "Permission session is closed.",
                )?));
            }
            match reply.value {
                Some(reason) => Ok(Either3::A(blocked(reply.env, &reason)?)),
                None => Ok(Either3::C(())),
            }
        })?
        .catch(move |error: CallbackContext<Unknown>| {
            Ok(Either3::A(blocked(error.env, presentation_error)?))
        })
}

fn blocked(env: Env, reason: &str) -> Result<Object<'static>> {
    let mut denied = Object::new(&env)?;
    denied.set_named_property("block", true)?;
    denied.set_named_property("reason", reason)?;
    Ok(denied)
}

pub fn register_callbacks(
    env: Env,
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
    let mut bridge = RegistrationBridge::new(&env, pi, bridge);
    let result_state = Arc::new(Mutex::new(ResultState::default()));
    let scoped_pi = ScopedPi::new(&env, bridge.bridge.pi())?;
    crate::interactive::editor::register(&scoped_pi, bridge.bridge.source(), Rc::clone(&node))?;
    scoped_pi.register_callback(crate::sample_callback::SampleCommand)?;
    let active_token = scoped_pi.is_active_check();
    let cleanup_state = result_state.clone();
    scoped_pi.on_close(move || cleanup_state.lock().clear_on_session_shutdown())?;
    let shutdown = env.create_function_from_closure("closeNativePromptQueue", move |ctx| {
        let context: Object = ctx.get(1)?;
        let session_id = ScopedPi::session_id(&context).unwrap_or_default();
        Ok(crate::prompt::close(*ctx.env, &session_id)?.to_unknown())
    })?;
    scoped_pi.on_shutdown(&shutdown)?;
    let previews = crate::interactive::preview::register(
        &scoped_pi,
        bridge.bridge.pi(),
        bridge.bridge.source(),
    )?;
    let preview_registered = previews.is_some();
    let startup_previews = previews.clone();
    let startup_node = Rc::clone(&node);
    let startup = env.create_function_from_closure("toolPermissionsSessionStart", move |ctx| {
        let context: Object = ctx.get(1)?;
        if let Some(previews) = &startup_previews {
            previews.bind_context(&context);
        }
        crate::lifecycle_callbacks::notify_session_start(*ctx.env, &context, &startup_node)?;
        Ok(Object::new(ctx.env)?.to_unknown())
    })?;
    scoped_pi.on(OnCallback::SessionStart, &startup)?;
    bridge.registrations.push("session_start".to_owned());
    let project = bridge
        .bridge
        .source()
        .and_then(|source| scoped_pi.project_config(&source).ok());
    bridge.register_tool_call(
        active_token.clone(),
        project,
        node,
        result_state.clone(),
        previews,
    )?;
    bridge.register_tool_result(active_token, result_state)?;
    bridge.registrations.push("session_shutdown".to_owned());
    bridge.registrations.push("command:permissions".to_owned());
    bridge.record(preview_registered, "entry_renderer:permission-preview");

    Ok(NativeRegistrationResponse {
        version: CONTRACT_VERSION,
        operation: NativeOperation::RegisterCallbacks,
        ok: true,
        nonce: request.nonce,
        registrations: bridge.registrations(),
    })
}
