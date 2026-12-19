use std::{cell::RefCell, rc::Rc, sync::Arc};

use parking_lot::Mutex;

use napi::bindgen_prelude::{
    Either, FnArgs, Function, FunctionRef, JsObjectValue, Object, PromiseRaw, Unknown,
};
use napi::{Env, JsValue, Result};

use crate::{OnCallback, Pi};

/// A Rust callback that registers its handlers through a session facade.
pub trait Callback: Sized + 'static {
    /// # Errors
    /// The callback cannot bind or register its required host capabilities.
    fn register(self, pi: &ScopedPi<'_>) -> Result<()>;
}

#[derive(Debug, thiserror::Error)]
enum SessionError {
    #[error("session state is unavailable")]
    Unavailable,
}

#[derive(Default)]
struct SessionState {
    closing: bool,
    closed: bool,
    cleanup: Vec<Box<dyn FnOnce() + Send>>,
}

#[derive(Clone, Default)]
struct SessionToken(Arc<Mutex<SessionState>>);

impl SessionToken {
    fn ensure_active(&self) -> Result<()> {
        let state = self.0.lock();
        if state.closed || state.closing {
            Err(napi::Error::from_reason(
                SessionError::Unavailable.to_string(),
            ))
        } else {
            Ok(())
        }
    }

    fn on_close(&self, cleanup: impl FnOnce() + Send + 'static) -> Result<()> {
        let mut state = self.0.lock();
        if state.closed || state.closing {
            return Err(napi::Error::from_reason(
                SessionError::Unavailable.to_string(),
            ));
        }
        state.cleanup.push(Box::new(cleanup));
        Ok(())
    }

    fn close(&self) -> bool {
        let cleanup = {
            let mut state = self.0.lock();
            if state.closed || state.closing {
                return false;
            }
            state.closing = true;
            std::mem::take(&mut state.cleanup)
        };
        for release in cleanup {
            release();
        }
        let mut state = self.0.lock();
        state.closed = true;
        state.closing = false;
        true
    }

    fn guarded_callback<A: 'static, R: 'static>(
        &self,
        action: impl Fn(A) -> R + Clone + Send + 'static,
    ) -> impl Fn(A) -> Result<R> + Clone + 'static {
        let stored = Arc::new(Mutex::new(Some(action)));
        let cleanup = stored.clone();
        {
            let mut state = self.0.lock();
            if state.closed || state.closing {
                cleanup.lock().take();
            } else {
                state.cleanup.push(Box::new(move || {
                    cleanup.lock().take();
                }));
            }
        }
        let token = self.clone();
        move |arg| {
            token.ensure_active()?;
            let action =
                stored.lock().as_ref().cloned().ok_or_else(|| {
                    napi::Error::from_reason(SessionError::Unavailable.to_string())
                })?;
            Ok(action(arg))
        }
    }
}

type ShutdownCallback = FunctionRef<FnArgs<(Unknown<'static>, Unknown<'static>)>, Unknown<'static>>;
type ShutdownSlot = Rc<RefCell<Option<ShutdownCallback>>>;

/// Rust-only registration facade; all its callbacks share one shutdown lifetime.
pub struct ScopedPi<'a> {
    env: &'a Env,
    pi: &'a Pi,
    token: SessionToken,
    shutdown: ShutdownSlot,
}

impl<'a> ScopedPi<'a> {
    /// Read the session identity from Pi's callback context.
    ///
    /// # Errors
    /// Returns an error if neither context shape can supply the session ID.
    pub fn session_id(context: &Object<'_>) -> Result<String> {
        if let Ok(id) = context.get_named_property::<String>("sessionId")
            && !id.is_empty()
        {
            return Ok(id);
        }
        let manager: Object = context.get_named_property("sessionManager")?;
        let get_id: Function<(), String> = manager.get_named_property("getSessionId")?;
        let id = get_id.apply(manager, ())?;
        if id.is_empty() {
            return Err(napi::Error::from_reason(
                "Permission prompt session identity is unavailable.",
            ));
        }
        Ok(id)
    }

    /// # Errors
    /// Pi cannot register shutdown or the session closes during registration.
    pub fn new(env: &'a Env, pi: &'a Pi) -> Result<Self> {
        let token = SessionToken::default();
        let shutdown_token = token.clone();
        let shutdown: ShutdownSlot = Rc::default();
        let cleanup = shutdown.clone();
        let handler = env.create_function_from_closure("piSessionShutdown", move |ctx| {
            let closed = shutdown_token.close();
            if closed && let Some(callback) = cleanup.borrow_mut().take() {
                let event: Unknown = ctx.get(0)?;
                let context: Unknown = ctx.get(1)?;
                return callback
                    .borrow_back(ctx.env)?
                    .call(FnArgs::from((event, context)))
                    .map(Either::B);
            }
            Ok(Either::A(closed))
        })?;
        pi.on(env, OnCallback::SessionShutdown, &handler)?;
        token.ensure_active()?;
        Ok(Self {
            env,
            pi,
            token,
            shutdown,
        })
    }

    /// Register temporary host cleanup to run once when the scope closes.
    ///
    /// # Errors
    /// Returns an error if the scope is closed or the handler cannot be retained.
    pub fn on_shutdown(
        &self,
        handler: &Function<'a, FnArgs<(Unknown<'static>, Unknown<'static>)>, Unknown<'static>>,
    ) -> Result<()> {
        self.token.ensure_active()?;
        *self.shutdown.borrow_mut() = Some(handler.create_ref()?);
        Ok(())
    }

    /// # Errors
    /// The session is closed or the callback cannot register.
    pub fn register_callback<T: Callback>(&self, callback: T) -> Result<()> {
        self.token.ensure_active()?;
        if let Err(error) = callback.register(self) {
            self.token.close();
            return Err(error);
        }
        self.token.ensure_active()
    }

    /// Register cleanup to run once when this session closes.
    ///
    /// # Errors
    /// Returns an error if shutdown has already started.
    pub fn on_close(&self, cleanup: impl FnOnce() + Send + 'static) -> Result<()> {
        self.token.on_close(cleanup)
    }

    /// Return a check tied to the session lifetime for host-bound authorization.
    pub fn is_active_check(&self) -> impl Fn() -> bool + Clone + 'static {
        let token = self.token.clone();
        move || token.ensure_active().is_ok()
    }

    #[must_use]
    pub fn env(&self) -> &'a Env {
        self.env
    }

    /// Capture the host's terminal-inheriting external editor capability.
    ///
    /// # Errors
    /// Returns an error if the session is closed or the capability is unavailable.
    pub fn external_editor(
        &self,
        capabilities: &napi::bindgen_prelude::Object,
    ) -> Result<crate::ExternalEditor> {
        self.token.ensure_active()?;
        crate::ExternalEditor::new(capabilities)
    }

    /// Capture Pi terminal text drawing for this session.
    ///
    /// # Errors
    /// Returns an error if the session is closed or the host cannot draw text.
    pub fn text_renderer(
        &self,
        capabilities: &napi::bindgen_prelude::Object,
    ) -> Result<crate::TextRenderer> {
        self.token.ensure_active()?;
        crate::TextRenderer::from_host(&capabilities.get_named_property("textRenderer")?)
    }

    /// Capture Pi's configuration and persisted trust capabilities for this session.
    ///
    /// # Errors
    /// Returns an error if the session is closed or the host is missing a capability.
    pub fn project_config(
        &self,
        capabilities: &napi::bindgen_prelude::Object,
    ) -> Result<crate::ProjectConfig> {
        self.token.ensure_active()?;
        crate::ProjectConfig::from_host(&capabilities.get_named_property("projectConfig")?)
    }

    /// Invoke Pi's process execution capability while this session is active.
    ///
    /// # Errors
    /// Returns an error if the session is closed or Pi cannot start the operation.
    pub fn exec(&self, command: String, args: Vec<String>) -> Result<Unknown<'static>> {
        self.token.ensure_active()?;
        self.pi.exec(self.env, command, args)
    }

    /// Read the working directory from the live Pi command context.
    ///
    /// # Errors
    /// The session is closed or the context does not supply a working directory.
    pub fn cwd(&self, context: &napi::bindgen_prelude::Object) -> Result<String> {
        self.token.ensure_active()?;
        context.get_named_property("cwd")
    }

    /// Ask Pi whether project-local trust is active for this context.
    ///
    /// # Errors
    /// The session is closed or the context cannot answer the trust query.
    pub fn is_project_trusted(&self, context: &napi::bindgen_prelude::Object) -> Result<bool> {
        self.token.ensure_active()?;
        let callback: Function<(), bool> = context.get_named_property("isProjectTrusted")?;
        callback.bind(*context)?.call(())
    }

    /// Reject host operations after the session has begun shutting down.
    ///
    /// # Errors
    /// Returns an error when the session is no longer active.
    pub fn ensure_active(&self) -> Result<()> {
        self.token.ensure_active()
    }

    pub fn guarded_callback<A: 'static, R: 'static>(
        &self,
        action: impl Fn(A) -> R + Clone + Send + 'static,
    ) -> impl Fn(A) -> Result<R> + Clone + 'static {
        self.token.guarded_callback(action)
    }

    /// # Errors
    /// The handler cannot be retained or registered with Pi.
    pub fn on(
        &self,
        event: OnCallback,
        handler: &Function<'a, FnArgs<(Unknown<'static>, Unknown<'static>)>, Unknown<'static>>,
    ) -> Result<()> {
        let handler = handler.create_ref()?;
        let token = self.token.clone();
        let guarded = self
            .env
            .create_function_from_closure("scopedEvent", move |ctx| {
                if token.ensure_active().is_err() {
                    return Ok(
                        PromiseRaw::<()>::reject(ctx.env, "session state is unavailable")?
                            .to_unknown(),
                    );
                }
                let event: Unknown = ctx.get(0)?;
                let context: Unknown = ctx.get(1)?;
                handler
                    .borrow_back(ctx.env)?
                    .call(FnArgs::from((event, context)))
            })?;
        self.pi.on(self.env, event, &guarded)
    }

    /// # Errors
    /// The handler cannot be retained or the command cannot be registered with Pi.
    pub fn register_command<Return>(
        &self,
        name: &str,
        description: &str,
        handler: &Function<'a, FnArgs<(Unknown<'static>, Unknown<'static>)>, Return>,
    ) -> Result<()>
    where
        Return: napi::bindgen_prelude::FromNapiValue + napi::bindgen_prelude::ToNapiValue + 'static,
    {
        let handler = handler.create_ref()?;
        let token = self.token.clone();
        let guarded: Function<FnArgs<(Unknown<'static>, Unknown<'static>)>, Return> = self
            .env
            .create_function_from_closure("scopedCommand", move |ctx| {
                token.ensure_active()?;
                let args: Unknown = ctx.get(0)?;
                let context: Unknown = ctx.get(1)?;
                handler
                    .borrow_back(ctx.env)?
                    .call(FnArgs::from((args, context)))
            })?;
        self.pi
            .register_command(self.env, name, description, guarded)
    }
}

#[cfg(test)]
mod tests {
    use super::SessionToken;

    #[test]
    fn shutdown_releases_callback_state_while_handler_is_retained() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        struct State(Arc<AtomicUsize>);
        impl Drop for State {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }

        let drops = Arc::new(AtomicUsize::new(0));
        let state = Arc::new(State(drops.clone()));
        let token = SessionToken::default();
        let handler = token.guarded_callback({
            let state = state.clone();
            move |()| {
                let _ = &state;
            }
        });
        drop(state);
        assert_eq!(drops.load(Ordering::SeqCst), 0);
        token.close();
        assert_eq!(
            drops.load(Ordering::SeqCst),
            1,
            "shutdown must release callback state"
        );
        assert!(handler(()).is_err());
    }

    #[test]
    fn shutdown_denies_new_work_during_cleanup() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };

        let token = SessionToken::default();
        let active_during_cleanup = Arc::new(AtomicBool::new(false));
        let observed = active_during_cleanup.clone();
        let cleanup_token = token.clone();
        token.0.lock().cleanup.push(Box::new(move || {
            observed.store(cleanup_token.ensure_active().is_ok(), Ordering::SeqCst);
        }));

        assert!(token.close());
        assert!(!active_during_cleanup.load(Ordering::SeqCst));
        assert!(token.ensure_active().is_err());
    }

    #[test]
    fn shutdown_closes_scope_when_cleanup_panics() {
        let token = SessionToken::default();
        token
            .0
            .lock()
            .cleanup
            .push(Box::new(|| panic!("cleanup failed")));
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| token.close()));
        assert!(result.is_err());
        assert!(token.ensure_active().is_err());
    }

    #[test]
    fn shutdown_runs_registered_session_cleanup() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let token = SessionToken::default();
        let cleared = Arc::new(AtomicBool::new(false));
        let observed = cleared.clone();
        token
            .on_close(move || observed.store(true, Ordering::SeqCst))
            .unwrap();
        token.close();
        assert!(cleared.load(Ordering::SeqCst));
    }

    #[test]
    fn shutdown_revokes_all_token_clones_once() {
        let token = SessionToken::default();
        let clone = token.clone();
        assert!(clone.ensure_active().is_ok());
        assert!(token.close());
        assert!(!clone.close());
        assert!(clone.ensure_active().is_err());
    }
}
