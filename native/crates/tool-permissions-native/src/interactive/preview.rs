use crate::prompt::{PreviewReview, PromptInteraction};
use crate::tool_call::ToolCallId;
use dashmap::DashMap;
use std::sync::{
    Arc, LazyLock, Weak,
    atomic::{AtomicBool, AtomicU32, Ordering},
};
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
};

use napi::bindgen_prelude::{
    ClassInstance, Either, FnArgs, Function, FunctionRef, JsObjectValue, Object,
};
use napi::{Env, Result};
use napi_derive::napi;
use pi_api::{Pi, ScopedPi, TextRenderer, ToolExpansion};

type Color = FnArgs<(String, String)>;
static NEXT_REVIEW: AtomicU32 = AtomicU32::new(1);
static SESSIONS: LazyLock<DashMap<String, Weak<Reviews>>> = LazyLock::new(DashMap::new);

#[derive(Default)]
struct Reviews {
    closed: AtomicBool,
    entries: DashMap<u32, (ToolCallId, PreviewReview)>,
}

#[derive(Clone, Default)]
pub(crate) struct SessionPreviews(Arc<Reviews>);

impl SessionPreviews {
    pub(crate) fn bind_context(&self, context: &Object) {
        let session_id = context
            .get_named_property::<String>("sessionId")
            .ok()
            .filter(|id| !id.is_empty())
            .or_else(|| {
                let manager: Object = context.get_named_property("sessionManager").ok()?;
                let get_id: Function<(), String> =
                    manager.get_named_property("getSessionId").ok()?;
                get_id.apply(manager, ()).ok()
            });
        if let Some(id) = session_id {
            self.bind_session(&id);
        }
    }

    fn bind_session(&self, session_id: &str) {
        if session_id.is_empty() || self.is_closed() {
            return;
        }
        let own = Arc::downgrade(&self.0);
        SESSIONS.insert(session_id.to_owned(), own.clone());
        if self.is_closed() {
            SESSIONS.remove_if(session_id, |_, registered| registered.ptr_eq(&own));
        }
    }

    pub(crate) fn for_session(session_id: &str) -> Option<Self> {
        SESSIONS
            .get(session_id)
            .and_then(|reviews| reviews.upgrade())
            .map(Self)
    }

    fn close(&self) {
        self.0.closed.store(true, Ordering::Release);
        self.0.entries.clear();
        let closed = Arc::downgrade(&self.0);
        SESSIONS.retain(|_, registered| !registered.ptr_eq(&closed));
    }

    fn is_closed(&self) -> bool {
        self.0.closed.load(Ordering::Acquire)
    }

    pub(crate) fn track(&self, call_id: &str, prompt: &PromptInteraction) -> Option<u32> {
        self.track_call(ToolCallId::parse(call_id).ok()?, prompt)
    }

    fn track_call(&self, call_id: ToolCallId, prompt: &PromptInteraction) -> Option<u32> {
        let review = prompt.preview_review();
        if self.is_closed() || !review.is_open() {
            return None;
        }
        let id = NEXT_REVIEW
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
            .ok()?;
        self.0.entries.retain(|_, (_, review)| review.is_open());
        self.0.entries.insert(id, (call_id, review));
        if self.is_closed() {
            self.0.entries.remove(&id);
            return None;
        }
        Some(id)
    }

    fn lookup(&self, preview: &Preview) -> Option<PreviewReview> {
        if self.is_closed() {
            return None;
        }
        let entry = self.0.entries.get(&preview.review_id?)?;
        let (call_id, review) = entry.value();
        (preview.tool_call_id.as_ref() == Some(call_id)).then(|| review.clone())
    }
}

#[napi(
    discriminant = "kind",
    discriminant_case = "snake_case",
    object_from_js = false
)]
#[derive(Clone, Copy)]
pub enum PreviewPlacement {
    Pinned { review_id: u32 },
    Inline {},
    Transcript { review_id: u32 },
    Prompt {},
}

#[derive(Clone, Default)]
pub(crate) struct PreviewCleanup(Rc<RefCell<Option<FunctionRef<(), ()>>>>);

impl PreviewCleanup {
    fn remember(&self, restore: Function<(), ()>) -> Result<()> {
        self.0.replace(Some(restore.create_ref()?));
        Ok(())
    }

    pub(crate) fn restore(&self, env: Env) -> Result<()> {
        let restore = self.0.take();
        if let Some(restore) = restore {
            restore.borrow_back(&env)?.call(())?;
        }
        Ok(())
    }
}

type ShowCard<'env> = Function<'env, (), Option<Function<'env, (), ()>>>;

pub(crate) fn bind_placement(
    env: &Env,
    target: Option<(SessionPreviews, ToolCallId)>,
    prompt: PromptInteraction,
    prefer_pinned: bool,
    cleanup: PreviewCleanup,
) -> Result<Function<'_, Object<'static>, PreviewPlacement>> {
    let placement = OnceCell::new();
    env.create_function_from_closure("placeBoundPermissionPreview", move |ctx| {
        let host: Object = ctx.get(0)?;
        let track = || -> Result<Option<u32>> {
            let Some((reviews, call_id)) = &target else {
                return Ok(None);
            };
            if !host.get_named_property::<bool>("canPublish")?
                || reviews.is_closed()
                || !prompt.is_open()
            {
                return Ok(None);
            }
            Ok(reviews.track_call(call_id.clone(), &prompt))
        };
        if !prompt.is_open() {
            return Ok(PreviewPlacement::Prompt {});
        }
        if let Some(&current) = placement.get() {
            return Ok(current);
        }
        let show = |operation| -> Result<bool> {
            if let Some(show) = host.get::<ShowCard>(operation)?
                && let Some(restore) = show.call(())?
            {
                cleanup.remember(restore)?;
                return Ok(true);
            }
            Ok(false)
        };
        let show_inline = || -> Result<bool> {
            let Some(ui) = host.get::<Object>("ui")? else {
                return Ok(false);
            };
            let Some(expansion) = ToolExpansion::from_ui(&ui)? else {
                return Ok(false);
            };
            if !show("showInline")? {
                return Ok(false);
            }
            expansion.expand(ctx.env)?;
            Ok(true)
        };
        let current = if prefer_pinned && let Some(review_id) = track()? {
            show("showPlaceholder")?;
            PreviewPlacement::Pinned { review_id }
        } else if show_inline()? {
            PreviewPlacement::Inline {}
        } else if !prefer_pinned && let Some(review_id) = track()? {
            PreviewPlacement::Transcript { review_id }
        } else {
            PreviewPlacement::Prompt {}
        };
        let _ = placement.set(current);
        Ok(current)
    })
}

struct PreviewTheme {
    color: FunctionRef<Color, String>,
    bold: FunctionRef<String, String>,
}

impl PreviewTheme {
    fn bind(theme: Object) -> Result<Self> {
        let color: Function<Color, String> = theme.get_named_property("fg")?;
        let bold: Function<String, String> = theme.get_named_property("bold")?;
        Ok(Self {
            color: color.bind(theme)?.create_ref()?,
            bold: bold.bind(theme)?.create_ref()?,
        })
    }
}

struct Preview {
    title: String,
    body: String,
    sticky_header: Option<String>,
    call_reference: Option<String>,
    pinned: bool,
    review_id: Option<u32>,
    tool_call_id: Option<ToolCallId>,
    line_count: u32,
}

impl Preview {
    fn from_entry(entry: &Object) -> Option<Self> {
        let data: Object = entry.get_named_property("data").ok()?;
        let body: String = data.get_named_property("body").ok()?;
        let line_count = u32::try_from(body.split('\n').count()).ok()?;
        Some(Self {
            title: data.get_named_property("title").ok()?,
            body,
            sticky_header: data.get_named_property("stickyHeader").ok(),
            call_reference: data.get_named_property("callReference").ok(),
            pinned: data.get_named_property("pinned").unwrap_or(false),
            review_id: data.get_named_property("reviewId").ok(),
            tool_call_id: data
                .get_named_property::<String>("toolCallId")
                .ok()
                .and_then(|id| ToolCallId::parse(&id).ok()),
            line_count,
        })
    }

    fn render(
        &self,
        env: Env,
        width: u32,
        review: Option<&PreviewReview>,
        text_renderer: &TextRenderer,
        theme: &PreviewTheme,
    ) -> Result<Vec<String>> {
        let Some(summary) = review.and_then(|review| review.summary(self.line_count)) else {
            return Ok(Vec::new());
        };
        let text = if summary.is_empty() {
            self.body.clone()
        } else {
            let color = theme.color.borrow_back(&env)?;
            let bold_title = theme.bold.borrow_back(&env)?.call(self.title.clone())?;
            let mut header = color.call(FnArgs::from(("accent".to_owned(), bold_title)))?;
            if let Some(sticky) = &self.sticky_header {
                header.push('\n');
                header.push_str(&color.call(FnArgs::from(("muted".to_owned(), sticky.clone())))?);
            }
            let summary = color.call(FnArgs::from(("dim".to_owned(), summary)))?;
            format!("{header}\n\n{summary}")
        };
        let text = match &self.call_reference {
            Some(reference) if self.pinned => {
                let reference = theme
                    .color
                    .borrow_back(&env)?
                    .call(FnArgs::from(("dim".to_owned(), reference.clone())))?;
                format!("{reference}\n\n{text}")
            }
            Some(reference) => format!("{reference}\n{text}"),
            None => text,
        };
        let text = if self.pinned {
            let heading = theme
                .bold
                .borrow_back(&env)?
                .call("◆ Active review — Awaiting permission".to_owned())?;
            let heading = theme
                .color
                .borrow_back(&env)?
                .call(FnArgs::from(("accent".to_owned(), heading)))?;
            format!("{heading}\n{text}")
        } else {
            text
        };
        text_renderer.draw(&env, text, width)
    }
}

pub(crate) fn register(
    scoped: &ScopedPi<'_>,
    pi: &Pi,
    source: Option<Object>,
) -> Result<Option<SessionPreviews>> {
    let Some(mut source) = source else {
        return Ok(None);
    };
    let Ok(text_renderer) = scoped.text_renderer(&source) else {
        return Ok(None);
    };
    let text_renderer = Rc::new(text_renderer);
    let env = scoped.env();
    let active = scoped.is_active_check();
    let reviews = SessionPreviews::default();
    let cleanup_reviews = reviews.clone();
    scoped.on_close(move || cleanup_reviews.close())?;
    let tracked_reviews = reviews.clone();
    let can_track = active.clone();
    let track: Function<(), Option<u32>> =
        env.create_function_from_closure("trackPermissionPreview", move |ctx| {
            if !can_track() {
                return Ok(None);
            }
            let id: String = ctx.get(0)?;
            let prompt: ClassInstance<PromptInteraction> = ctx.get(1)?;
            Ok(tracked_reviews.track(&id, &prompt))
        })?;
    source.set_named_property("trackPermissionPreview", track)?;
    let rendered_reviews = reviews.clone();
    let renderer: Function<(), Either<Object<'static>, ()>> =
        env.create_function_from_closure("permissionPreview", move |ctx| {
            let entry: Object = ctx.get(0)?;
            let Some(preview) = Preview::from_entry(&entry) else {
                return Ok(Either::B(()));
            };
            let theme = PreviewTheme::bind(ctx.get(2)?)?;
            let review = rendered_reviews.lookup(&preview);
            let text_renderer = Rc::clone(&text_renderer);
            let active = active.clone();
            let render: Function<u32, Vec<String>> =
                ctx.env
                    .create_function_from_closure("renderPermissionPreview", move |ctx| {
                        if !active() {
                            return Ok(Vec::new());
                        }
                        preview.render(
                            *ctx.env,
                            ctx.get(0)?,
                            review.as_ref(),
                            &text_renderer,
                            &theme,
                        )
                    })?;
            let invalidate: Function<(), ()> = ctx
                .env
                .create_function_from_closure("invalidate", |_| Ok(()))?;
            let mut component = Object::new(ctx.env)?;
            component.set_named_property("render", render)?;
            component.set_named_property("invalidate", invalidate)?;
            Ok(Either::A(component))
        })?;
    pi.register_entry_renderer(env, "permission-preview", &renderer)?;
    Ok(Some(reviews))
}
