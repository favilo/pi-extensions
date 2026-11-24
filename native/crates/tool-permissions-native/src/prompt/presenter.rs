use napi::bindgen_prelude::{FnArgs, Function, JsObjectValue, Object, PromiseRaw, Unknown};
use napi::{Env, JsValue, Result};

use super::interaction::PromptInteraction;

type SetupArgs = FnArgs<(
    Unknown<'static>,
    Unknown<'static>,
    Unknown<'static>,
    Unknown<'static>,
)>;
type PromptResult = PromiseRaw<'static, Unknown<'static>>;

pub(crate) fn present(
    env: &Env,
    interaction: PromptInteraction,
    ui: Object,
    setup: Function<SetupArgs, Object<'static>>,
    cancelled: Function<(), bool>,
) -> Result<PromptResult> {
    if !interaction.is_open() || cancelled.call(())? {
        interaction.take_settlement();
        return PromiseRaw::resolve(env, cancellation(env)?.to_unknown());
    }
    let setup = setup.create_ref()?;
    let cancelled = cancelled.create_ref()?;
    let factory: Function<(), Object<'static>> =
        env.create_function_from_closure("permissionPromptFactory", move |ctx| {
            let finish: Function<FnArgs<(Object,)>, ()> = ctx.get(3)?;
            if !interaction.is_open() || cancelled.borrow_back(ctx.env)?.call(())? {
                interaction.take_settlement();
                finish.call(FnArgs::from((cancellation(ctx.env)?,)))?;
                return create_component(ctx.env, None);
            }
            let bindings = setup.borrow_back(ctx.env)?.call(FnArgs::from((
                ctx.get(0)?,
                ctx.get(1)?,
                ctx.get(2)?,
                ctx.get(3)?,
            )))?;
            create_component(ctx.env, Some(&bindings))
        })?;
    let custom: Function<FnArgs<(Function<(), Object<'static>>,)>, PromptResult> =
        ui.get_named_property("custom")?;
    custom.apply(ui, FnArgs::from((factory,)))
}

fn cancellation(env: &Env) -> Result<Object<'static>> {
    let mut value = Object::new(env)?;
    value.set_named_property("allowed", false)?;
    value.set_named_property("decision", "cancel")?;
    Ok(value)
}

fn create_component(env: &Env, bindings: Option<&Object>) -> Result<Object<'static>> {
    let mut component = Object::new(env)?;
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
