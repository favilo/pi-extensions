use crate::rule_save::destination::PolicyScope;
use napi::bindgen_prelude::{FnArgs, Function, JsObjectValue, Object, PromiseRaw, Unknown};
use napi::{Env, JsValue, Result};
use pi_api::{ExternalEditor, NodeHost, ProjectConfig, ScopedPi, Ui};
use std::rc::Rc;

struct EditorHost {
    editor: Rc<ExternalEditor>,
    project: ProjectConfig,
}

pub(crate) fn register(
    scoped_pi: &ScopedPi<'_>,
    capabilities: Option<Object<'_>>,
    node: Rc<NodeHost>,
) -> Result<()> {
    let host = capabilities.and_then(|source| {
        Some(EditorHost {
            editor: Rc::new(scoped_pi.external_editor(&source).ok()?),
            project: scoped_pi.project_config(&source).ok()?,
        })
    });
    let active = scoped_pi.is_active_check();
    let handler: Function<FnArgs<(Unknown<'static>, Unknown<'static>)>, PromiseRaw<'static, ()>> =
        scoped_pi
            .env()
            .create_function_from_closure("toolPermissionsCommand", move |ctx| {
                let args: String = ctx.get(0)?;
                let context: Object = ctx.get(1)?;
                let Some(ui) = Ui::from_session(&context)?.map(Rc::new) else {
                    return PromiseRaw::resolve(ctx.env, ());
                };
                let result = open_editor(
                    *ctx.env,
                    &context,
                    &args,
                    &ui,
                    host.as_ref(),
                    &node,
                    active.clone(),
                );
                match result {
                    Ok(Some(promise)) => Ok(promise),
                    Ok(None) => PromiseRaw::resolve(ctx.env, ()),
                    Err(error) => {
                        ui.notify(ctx.env, &error.reason, "error")?;
                        PromiseRaw::resolve(ctx.env, ())
                    }
                }
            })?;
    scoped_pi.register_command(
        "permissions",
        "Edit user or local tool permissions",
        &handler,
    )
}

fn open_editor(
    env: Env,
    context: &Object,
    args: &str,
    ui: &Rc<Ui>,
    host: Option<&EditorHost>,
    node: &NodeHost,
    active: impl Fn() -> bool + 'static,
) -> Result<Option<PromiseRaw<'static, ()>>> {
    let (scope, label) = match args.trim() {
        "" | "user" => (PolicyScope::User, "user"),
        "local" => (PolicyScope::Project, "local"),
        _ => {
            ui.notify(&env, "Usage: /permissions [user|local]", "error")?;
            return Ok(None);
        }
    };
    let Some(host) = host else {
        ui.notify(&env, "The permissions editor is unavailable.", "error")?;
        return Ok(None);
    };
    let cwd: String = context.get_named_property("cwd")?;
    let path = scope
        .resolve(env, node.file_system(), &host.project, &cwd)
        .map_err(|error| napi::Error::from_reason(error.to_string()))?;
    let editor = Rc::clone(&host.editor);
    if context.get_named_property::<String>("mode").ok().as_deref() != Some("tui") {
        ui.notify(
            &env,
            "The permissions editor is only available in interactive TUI mode.",
            "error",
        )?;
        return Ok(None);
    }
    let args = label;
    prepare_policy_file(env, node, &path).map_err(|error| {
        napi::Error::from_reason(format!(
            "Could not prepare {args} permission policy at {path}: {}",
            error.reason
        ))
    })?;
    let heading = format!("Editing {args} permissions at {path}…");
    let factory_ui = Rc::clone(ui);
    let factory: Function<(), Object<'static>> =
        env.create_function_from_closure("permissionEditorComponent", move |ctx| {
            let tui: Unknown = ctx.get(0)?;
            let done: Function<(), ()> = ctx.get(3)?;
            let mut component = Object::new(ctx.env)?;
            let heading = heading.clone();
            let render: Function<u32, Vec<String>> =
                ctx.env.create_function_from_closure("render", move |ctx| {
                    let width = ctx.get::<u32>(0)?.max(1) as usize;
                    Ok(heading
                        .chars()
                        .collect::<Vec<_>>()
                        .chunks(width)
                        .map(|line| line.iter().collect())
                        .collect::<Vec<String>>())
                })?;
            let invalidate: Function<(), ()> = ctx
                .env
                .create_function_from_closure("invalidate", |_| Ok(()))?;
            component.set_named_property("render", render)?;
            component.set_named_property("invalidate", invalidate)?;
            if !active() {
                return Err(napi::Error::from_reason("Permission session is closed."));
            }
            let done = Rc::new(done.create_ref()?);
            let done_ok = Rc::clone(&done);
            let completed = Rc::new(std::cell::Cell::new(false));
            let completed_ok = Rc::clone(&completed);
            let launch = editor.launch(ctx.env, tui, path.clone())?;
            let ui_ok = Rc::clone(&factory_ui);
            let ui_error = Rc::clone(&factory_ui);
            let failed = format!("Editor exited without saving {path}.");
            let _settlement = launch
                .then(move |settled| {
                    let notice = if settled.value {
                        Ok(())
                    } else {
                        ui_ok.notify(&settled.env, &failed, "error")
                    };
                    completed_ok.set(true);
                    done_ok.borrow_back(&settled.env)?.call(())?;
                    notice
                })?
                .catch(
                    move |settled: napi::bindgen_prelude::CallbackContext<Unknown>| {
                        let notice = ui_error.notify(
                            &settled.env,
                            &rejection_message(&settled.value),
                            "error",
                        );
                        if !completed.replace(true) {
                            done.borrow_back(&settled.env)?.call(())?;
                        }
                        notice
                    },
                )?;
            Ok(component)
        })?;
    let promise = ui.custom_factory(&env, factory)?;
    let ui = Rc::clone(ui);
    Ok(Some(promise.catch(
        move |settled: napi::bindgen_prelude::CallbackContext<Unknown>| {
            ui.notify(&settled.env, &rejection_message(&settled.value), "error")
        },
    )?))
}

fn prepare_policy_file(env: Env, node: &NodeHost, path: &str) -> Result<()> {
    let fs = node.file_system();
    let parent = fs.dirname(&env, path)?;
    fs.mkdir(&env, &parent, true)?;
    fs.append_file(&env, path, "")
}

fn rejection_message(value: &Unknown) -> String {
    value
        .coerce_to_string()
        .and_then(napi::JsString::into_utf8)
        .and_then(napi::JsStringUtf8::into_owned)
        .unwrap_or_else(|_| "The permissions editor failed.".to_owned())
}
