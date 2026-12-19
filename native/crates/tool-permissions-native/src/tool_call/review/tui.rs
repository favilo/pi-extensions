//! Adapts Rust-owned reviews to the shared Pi TUI presenter during migration.

use super::{
    BashReview, CustomReview, DestinationReview, PolicyWarning, ReviewTool, ReviewedTarget,
    ToolCallId, WarningOutcome,
};
use crate::contract::{PromptQueueDecision, PromptQueueResolution};
use crate::interactive::preview::{PreviewCleanup, SessionPreviews, bind_placement};
use crate::prompt::{PromptInteraction, QueuedPrompt, RegisteredRule};
use crate::rule_save::destination::PolicyScope;
use crate::tool_call::ResultState;
use napi::bindgen_prelude::{
    FnArgs, Function, FunctionRef, JavaScriptClassExt, JsObjectValue, Object, PromiseRaw, Unknown,
};
use napi::{Env, JsValue, Result};
use napi_derive::napi;
use parking_lot::Mutex;
use pi_api::{NodeHost, ScopedPi, bind_arguments};
use std::{rc::Rc, sync::Arc};

#[napi(
    discriminant = "kind",
    discriminant_case = "snake_case",
    object_from_js = false
)]
pub enum ReviewRequest {
    Destination { review: DestinationReview },
    PolicyWarning { review: PolicyWarningReview },
    Bash { review: BashReview },
    Custom { review: CustomReview },
    Activated { review: ActivatedReview },
}

#[napi(object)]
pub struct ActivatedReview {
    pub tool_call_id: Option<String>,
    pub title: String,
    pub body: String,
    pub sticky_header: Option<String>,
    pub preview_text: Option<String>,
}

impl ReviewRequest {
    fn for_activated_presenter(self, target: Option<ToolCallId>) -> Self {
        let (title, body, sticky_header, preview_text) = match self {
            Self::Destination { review } => (
                review.title,
                review.body,
                review.sticky_header,
                review.preview_text,
            ),
            Self::Bash { review } => (review.title, review.body, None, Some(review.command)),
            Self::Custom { review } => (review.title, review.body, None, None),
            Self::PolicyWarning { review } => (review.title, review.body, None, None),
            Self::Activated { .. } => return self,
        };
        Self::Activated {
            review: ActivatedReview {
                tool_call_id: target.map(ToolCallId::into_string),
                title,
                body,
                sticky_header,
                preview_text,
            },
        }
    }
}

type ReviewArguments = FnArgs<(ReviewRequest, Unknown<'static>, Option<Object<'static>>)>;
type ReviewPromise = PromiseRaw<'static, TuiOutcome>;

pub(crate) struct TuiPresenter {
    present_review: FunctionRef<ReviewArguments, ReviewPromise>,
    result_state: Arc<Mutex<ResultState>>,
    previews: Option<SessionPreviews>,
}

pub(crate) enum TuiReview {
    Destination(DestinationReview),
    Bash(BashReview),
    Custom(CustomReview),
    Policy {
        id: ToolCallId,
        warning: PolicyWarning,
    },
}

enum ReviewTarget {
    Tool {
        cwd: String,
        subject: ReviewedTarget,
    },
    Policy(PolicyWarning),
}

#[napi(object)]
pub(crate) struct PolicyWarningReview {
    pub tool_call_id: String,
    pub cwd: String,
    pub path: String,
    pub title: String,
    pub body: String,
    pub diagnostic: String,
    pub tool_name: Option<String>,
}

impl TuiReview {
    fn interaction(&self) -> PromptInteraction {
        let (cwd, rule) = match self {
            Self::Destination(review) => (
                &review.cwd,
                RegisteredRule::Path {
                    tool: review.tool_name.unwrap_or(ReviewTool::Write).name(),
                    pattern: review.suggested_pattern.clone(),
                    subject: review.path.clone(),
                },
            ),
            Self::Bash(review) => (
                &review.cwd,
                RegisteredRule::Bash {
                    pattern: review.suggested_pattern.clone(),
                    subcommands: review.subcommands.clone(),
                    subject: review.command.clone(),
                },
            ),
            Self::Custom(review) => (
                &review.cwd,
                review
                    .rule_draft
                    .as_ref()
                    .map_or(RegisteredRule::Disabled, |draft| {
                        RegisteredRule::CustomEditOnly {
                            tool: review.custom_tool.clone(),
                            draft: draft.clone(),
                        }
                    }),
            ),
            Self::Policy { warning, .. } => (&warning.cwd, RegisteredRule::Disabled),
        };
        PromptInteraction::for_review(cwd.clone(), rule)
    }

    fn tool_call_id(&self) -> Option<ToolCallId> {
        match self {
            Self::Destination(review) => ToolCallId::parse(&review.tool_call_id).ok(),
            Self::Bash(review) => ToolCallId::parse(&review.tool_call_id).ok(),
            Self::Custom(review) => ToolCallId::parse(&review.tool_call_id).ok(),
            Self::Policy { id, .. } => Some(id.clone()),
        }
    }

    fn into_request(self) -> (ReviewRequest, ReviewTarget) {
        match self {
            Self::Destination(review) => {
                let target = ReviewTarget::Tool {
                    cwd: review.cwd.clone(),
                    subject: ReviewedTarget::Path {
                        path: review.path.clone(),
                        tool: review.tool_name.unwrap_or(ReviewTool::Write),
                    },
                };
                (ReviewRequest::Destination { review }, target)
            }
            Self::Bash(review) => {
                let target = ReviewTarget::Tool {
                    cwd: review.cwd.clone(),
                    subject: ReviewedTarget::Command(review.command.clone()),
                };
                (ReviewRequest::Bash { review }, target)
            }
            Self::Custom(review) => {
                let target = ReviewTarget::Tool {
                    cwd: review.cwd.clone(),
                    subject: ReviewedTarget::Custom {
                        name: review.custom_tool.clone(),
                        allow_rule_save: review.rule_draft.is_some(),
                    },
                };
                (ReviewRequest::Custom { review }, target)
            }
            Self::Policy { id, warning } => {
                let review = PolicyWarningReview {
                    tool_call_id: id.into_string(),
                    cwd: warning.cwd.clone(),
                    path: warning.path.clone(),
                    title: warning.title().to_owned(),
                    body: warning.body(),
                    diagnostic: warning.diagnostic.clone(),
                    tool_name: warning.tool_name().map(str::to_owned),
                };
                (
                    ReviewRequest::PolicyWarning { review },
                    ReviewTarget::Policy(warning),
                )
            }
        }
    }
}

impl TuiPresenter {
    pub(crate) fn from_bridge(
        source: Object,
        result_state: Arc<Mutex<ResultState>>,
        previews: Option<SessionPreviews>,
    ) -> Result<Option<Self>> {
        let Some(present) =
            source.get::<Function<ReviewArguments, ReviewPromise>>("presentPermissionReview")?
        else {
            return Ok(None);
        };
        Ok(Some(Self {
            present_review: present.bind(source)?.create_ref()?,
            result_state,
            previews,
        }))
    }

    fn activation<'env>(
        &self,
        env: &'env Env,
        signal: Object<'env>,
        interaction: PromptInteraction,
        preview_target: Option<ToolCallId>,
        prefer_pinned: bool,
        cleanup: PreviewCleanup,
    ) -> Result<Object<'env>> {
        let mut activated = Object::new(env)?;
        activated.set_named_property("signal", signal)?;
        activated.set_named_property("interaction", interaction.clone().into_instance(env)?)?;
        activated.set_named_property(
            "placePreview",
            bind_placement(
                env,
                self.previews.clone().zip(preview_target),
                interaction,
                prefer_pinned,
                cleanup,
            )?,
        )?;
        Ok(activated)
    }

    pub(crate) fn present(
        &self,
        env: Env,
        review: TuiReview,
        context: Object<'static>,
        node: Rc<NodeHost>,
        active: impl Fn() -> bool + Clone + 'static,
    ) -> Result<PromiseRaw<'static, Option<String>>> {
        let tool_call_id = review.tool_call_id();
        let queue = tool_call_id
            .clone()
            .zip(ScopedPi::session_id(&context).ok())
            .map(|(tool_call_id, session_id)| QueuedPrompt {
                session_id,
                tool_call_id,
            });
        let steering_target = match &review {
            TuiReview::Policy { warning, .. } if warning.tool_name().is_none() => None,
            _ => tool_call_id,
        };
        let interaction = queue.as_ref().map(|_| review.interaction());
        let (review, target) = review.into_request();
        let result_state = Arc::clone(&self.result_state);
        let present = self.present_review.borrow_back(&env)?;
        let pending = if let (Some(queue), Some(interaction)) = (queue, interaction.as_ref()) {
            let resolving = interaction.clone();
            let closing = interaction.clone();
            let cleanup = PreviewCleanup::default();
            queue
                .present(
                    &env,
                    context.get("signal")?,
                    active.clone(),
                    |signal| {
                        let activation = self.activation(
                            &env,
                            signal,
                            interaction.clone(),
                            steering_target.clone(),
                            matches!(&review, ReviewRequest::Bash { .. }),
                            cleanup.clone(),
                        )?;
                        bind_arguments(
                            &present,
                            FnArgs::from((
                                (),
                                review.for_activated_presenter(steering_target.clone()),
                                context.to_unknown(),
                                activation,
                            )),
                        )?
                        .create_ref()
                    },
                    move |outcome| outcome.queue_resolution(resolving.has_saved_approval()),
                )?
                .finally(move |env| {
                    closing.take_settlement();
                    // A Pi rendering error must not change the permission outcome.
                    let _ = cleanup.restore(env);
                    Ok(())
                })?
        } else {
            present
                .call(FnArgs::from((review, context.to_unknown(), None)))?
                .then(|reply| Ok(Some(reply.value)))?
        };
        pending.then(move |reply| {
            let mut outcome = reply.value.unwrap_or(TuiOutcome {
                allowed: Some(false),
                decision: ReviewDecision::Cancel,
                steering: None,
                pattern: None,
                scope: None,
            });
            if let Some(interaction) = interaction {
                outcome.allowed = Some(outcome.requested_allow());
                let saved = interaction.take_saved_approval();
                if matches!(outcome.decision, ReviewDecision::AllowPattern) {
                    // The registered presenter reports intent, not what was saved.
                    (outcome.pattern, outcome.scope) = match saved {
                        Some(saved) => (Some(saved.pattern), Some(saved.scope)),
                        None => (None, None),
                    };
                }
            }
            if !active() {
                return Ok(Some("Permission session is closed.".to_owned()));
            }
            let denial = match target {
                ReviewTarget::Tool { cwd, subject } => {
                    outcome.settle(reply.env, &node, &cwd, &subject)
                }
                ReviewTarget::Policy(warning) => warning.settle(
                    reply.env,
                    &node,
                    outcome.warning_outcome(),
                    outcome.steering.as_deref(),
                ),
            };
            if denial.is_none()
                && active()
                && let (Some(id), Some(text)) = (steering_target, outcome.steering)
            {
                result_state.lock().record_steering(id, text);
            }
            Ok(denial)
        })
    }
}

#[napi(object)]
pub(crate) struct TuiOutcome {
    // Only the compatibility route requires the legacy flag.
    pub allowed: Option<bool>,
    pub decision: ReviewDecision,
    pub steering: Option<String>,
    pub pattern: Option<String>,
    pub scope: Option<PolicyScope>,
}

#[napi(string_enum = "snake_case")]
pub enum ReviewDecision {
    AllowOnce,
    AllowPattern,
    Deny,
    Cancel,
}

impl TuiOutcome {
    fn requested_allow(&self) -> bool {
        self.allowed.unwrap_or(matches!(
            self.decision,
            ReviewDecision::AllowOnce | ReviewDecision::AllowPattern
        ))
    }

    fn queue_resolution(&self, saved_approval: bool) -> PromptQueueResolution {
        let approved = match self.decision {
            ReviewDecision::AllowOnce => true,
            ReviewDecision::AllowPattern => saved_approval,
            ReviewDecision::Deny | ReviewDecision::Cancel => false,
        };
        let decision = if self.requested_allow() && approved {
            PromptQueueDecision::Allow
        } else {
            PromptQueueDecision::Deny
        };
        let steering = match self.decision {
            ReviewDecision::Cancel => None,
            _ => self.steering.clone(),
        };
        PromptQueueResolution { decision, steering }
    }

    fn warning_outcome(&self) -> WarningOutcome {
        match (self.allowed, &self.decision, &self.pattern, self.scope) {
            (Some(true), ReviewDecision::AllowOnce, None, None) => WarningOutcome::AllowOnce,
            (Some(false), ReviewDecision::Cancel, None, None) => WarningOutcome::Cancel,
            _ => WarningOutcome::Deny,
        }
    }

    fn settle(
        &self,
        env: Env,
        node: &NodeHost,
        cwd: &str,
        subject: &ReviewedTarget,
    ) -> Option<String> {
        let (allowed, label) = match (
            self.allowed,
            &self.decision,
            self.pattern.as_ref(),
            self.scope,
        ) {
            (Some(true), ReviewDecision::AllowOnce, None, None) => (true, "allow_once"),
            (Some(true), ReviewDecision::AllowPattern, Some(_), Some(_))
                if subject.allows_rule_save() =>
            {
                (true, "allow_pattern")
            }
            (Some(false), ReviewDecision::Deny, None, None) => (false, "deny"),
            (Some(false), ReviewDecision::Cancel, None, None) => (false, "cancel"),
            _ => {
                return Some(format!(
                    "Could not verify {} permission review.",
                    subject.tool()
                ));
            }
        };
        let mut line = subject.audit_record(cwd, label);
        if let (Some(pattern), Some(scope)) = (self.pattern.as_deref(), self.scope) {
            line["pattern"] = pattern.into();
            line["scope"] = scope.as_str().into();
        }
        if let Some(steering) = &self.steering {
            line["steering"] = steering.as_str().into();
        }
        crate::audit::storage::append_permission_record(env, node, line);
        if allowed {
            None
        } else {
            Some(
                match self.steering.as_deref().filter(|text| !text.is_empty()) {
                    Some(steering) => format!("{} (reason: {steering})", subject.denial()),
                    None => subject.denial(),
                },
            )
        }
    }
}
