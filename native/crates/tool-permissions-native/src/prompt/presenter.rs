use napi::bindgen_prelude::{
    FnArgs, Function, FunctionRef, JsObjectValue, Object, PromiseRaw, Unknown,
};
use napi::{Env, JsValue, Result};
use pi_api::bind_arguments;
use std::{cell::RefCell, rc::Rc};

use super::interaction::PromptInteraction;

type SetupArgs = FnArgs<(
    Unknown<'static>,
    Unknown<'static>,
    Unknown<'static>,
    Unknown<'static>,
)>;
type PromptResult = PromiseRaw<'static, Unknown<'static>>;
type Finish = FunctionRef<FnArgs<(Object<'static>,)>, ()>;
pub(super) type SubscribeCancellation = FunctionRef<Unknown<'static>, Function<'static, (), ()>>;
type Subscription = Rc<RefCell<Option<FunctionRef<(), ()>>>>;

pub(crate) fn present(
    env: Env,
    interaction: PromptInteraction,
    ui: Object,
    setup: FunctionRef<SetupArgs, Object<'static>>,
    cancelled: FunctionRef<(), bool>,
    subscribe: Option<SubscribeCancellation>,
) -> Result<PromptResult> {
    let subscription = Subscription::default();
    let pending = show(
        env,
        interaction.clone(),
        ui,
        setup,
        cancelled,
        subscribe,
        Rc::clone(&subscription),
    );
    match pending {
        Ok(mut pending) => pending.finally(move |env| {
            interaction.take_settlement();
            release_subscription(&env, &subscription)
        }),
        Err(error) => {
            interaction.take_settlement();
            release_subscription(&env, &subscription)?;
            Err(error)
        }
    }
}

fn release_subscription(env: &Env, subscription: &Subscription) -> Result<()> {
    let unsubscribe = subscription.borrow_mut().take();
    if let Some(unsubscribe) = unsubscribe {
        unsubscribe.borrow_back(env)?.call(())?;
    }
    Ok(())
}

fn show(
    env: Env,
    interaction: PromptInteraction,
    ui: Object,
    setup: FunctionRef<SetupArgs, Object<'static>>,
    cancelled: FunctionRef<(), bool>,
    subscribe: Option<SubscribeCancellation>,
    subscription: Subscription,
) -> Result<PromptResult> {
    if !interaction.is_open() || cancelled.borrow_back(&env)?.call(())? {
        interaction.take_settlement();
        return PromiseRaw::resolve(&env, cancellation(env)?.to_unknown());
    }
    let factory: Function<(), Object<'static>> =
        env.create_function_from_closure("permissionPromptFactory", move |ctx| {
            let finish: Function<FnArgs<(Object,)>, ()> = ctx.get(3)?;
            if !interaction.is_open() || cancelled.borrow_back(ctx.env)?.call(())? {
                interaction.take_settlement();
                finish.call(FnArgs::from((cancellation(*ctx.env)?,)))?;
                return create_component(*ctx.env, None);
            }
            let complete = bind_completion(ctx.env, interaction.clone(), finish.create_ref()?)?;
            if let Some(subscribe) = &subscribe {
                let cancel: Function<(), ()> =
                    bind_arguments(&complete, FnArgs::from(((), cancellation(*ctx.env)?)))?;
                let unsubscribe = subscribe.borrow_back(ctx.env)?.call(cancel.to_unknown())?;
                subscription.replace(Some(unsubscribe.create_ref()?));
                if !interaction.is_open() || cancelled.borrow_back(ctx.env)?.call(())? {
                    cancel.call(())?;
                    return create_component(*ctx.env, None);
                }
            }
            let bindings = setup.borrow_back(ctx.env)?.call(FnArgs::from((
                ctx.get(0)?,
                ctx.get(1)?,
                ctx.get(2)?,
                complete.to_unknown(),
            )))?;
            create_component(*ctx.env, Some(&bindings))
        })?;
    let custom: Function<FnArgs<(Function<(), Object<'static>>,)>, PromptResult> =
        ui.get_named_property("custom")?;
    custom.apply(ui, FnArgs::from((factory,)))
}

fn bind_completion<'env>(
    env: &'env Env,
    interaction: PromptInteraction,
    finish: Finish,
) -> Result<Function<'env, Object<'static>, ()>> {
    env.create_function_from_closure("finishPermissionPrompt", move |ctx| {
        if interaction.take_settlement() {
            finish
                .borrow_back(ctx.env)?
                .call(FnArgs::from((ctx.get(0)?,)))?;
        }
        Ok(())
    })
}

fn cancellation(env: Env) -> Result<Object<'static>> {
    let mut value = Object::new(&env)?;
    value.set_named_property("allowed", false)?;
    value.set_named_property("decision", "cancel")?;
    Ok(value)
}

fn create_component(env: Env, bindings: Option<&Object>) -> Result<Object<'static>> {
    let mut component = Object::new(&env)?;
    component.set_named_property("focused", false)?;
    let invalidate: Function<(), ()> =
        env.create_function_from_closure("invalidate", |_| Ok(()))?;
    component.set_named_property("invalidate", invalidate)?;
    if let Some(bindings) = bindings {
        let render: Function<u32, Vec<String>> = bindings.get_named_property("render")?;
        let handle_input: Function<String, ()> = bindings.get_named_property("handleInput")?;
        component.set_named_property("render", render)?;
        component.set_named_property("handleInput", handle_input)?;
    } else {
        let render: Function<u32, Vec<String>> =
            env.create_function_from_closure("renderCancelledPrompt", |_| Ok(Vec::new()))?;
        component.set_named_property("render", render)?;
    }
    Ok(component)
}
