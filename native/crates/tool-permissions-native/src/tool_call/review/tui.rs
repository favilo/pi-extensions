//! Adapts Rust-owned reviews to the shared Pi TUI presenter during migration.

use super::{
    BashReview, CustomReview, DestinationReview, MISSING_REVIEW_SESSION, PolicyWarning, ReviewTool,
    ReviewedTarget, ToolCallId, WarningOutcome,
};
use crate::contract::{PromptQueueDecision, PromptQueueResolution};
use crate::interactive::preview::{PreviewCleanup, SessionPreviews, bind_placement};
use crate::prompt::{
    CancellationCause, PromptInteraction, QueuedPrompt, RegisteredRule, RuleWorker,
};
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

type ReviewArguments = FnArgs<(ReviewRequest, Unknown<'static>, Object<'static>)>;
type ReviewPromise = PromiseRaw<'static, TuiOutcome>;

pub(crate) struct TuiPresenter {
    present_review: FunctionRef<ReviewArguments, ReviewPromise>,
    result_state: Arc<Mutex<ResultState>>,
    previews: Option<SessionPreviews>,
    rule_worker: Option<RuleWorker>,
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

    fn into_request(self, reference: Option<ToolCallId>) -> (ReviewRequest, ReviewTarget) {
        let (title, body, sticky_header, preview_text, target) = match self {
            Self::Destination(review) => (
                review.title,
                review.body,
                review.sticky_header,
                review.preview_text,
                ReviewTarget::Tool {
                    cwd: review.cwd,
                    subject: ReviewedTarget::Path {
                        path: review.path,
                        tool: review.tool_name.unwrap_or(ReviewTool::Write),
                    },
                },
            ),
            Self::Bash(review) => (
                review.title,
                review.body,
                None,
                Some(review.command.clone()),
                ReviewTarget::Tool {
                    cwd: review.cwd,
                    subject: ReviewedTarget::Command(review.command),
                },
            ),
            Self::Custom(review) => (
                review.title,
                review.body,
                None,
                None,
                ReviewTarget::Tool {
                    cwd: review.cwd,
                    subject: ReviewedTarget::Custom {
                        name: review.custom_tool,
                        allow_rule_save: review.rule_draft.is_some(),
                    },
                },
            ),
            Self::Policy { warning, .. } => (
                warning.title().to_owned(),
                warning.body(),
                None,
                None,
                ReviewTarget::Policy(warning),
            ),
        };
        (
            ReviewRequest::Activated {
                review: ActivatedReview {
                    tool_call_id: reference.map(ToolCallId::into_string),
                    title,
                    body,
                    sticky_header,
                    preview_text,
                },
            },
            target,
        )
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
            rule_worker: RuleWorker::from_bridge(&source)?,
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
        let interaction = match &self.rule_worker {
            Some(worker) => interaction.with_rule_worker(worker.bind(*env, signal)?),
            None => interaction,
        };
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
        let (Some(queue_id), Ok(session_id)) =
            (tool_call_id.clone(), ScopedPi::session_id(&context))
        else {
            return Err(napi::Error::from_reason(MISSING_REVIEW_SESSION));
        };
        let queue = QueuedPrompt {
            session_id,
            tool_call_id: queue_id,
        };
        let steering_target = match &review {
            TuiReview::Policy { warning, .. } if warning.tool_name().is_none() => None,
            _ => tool_call_id,
        };
        let interaction = review.interaction();
        let prefer_pinned = matches!(review, TuiReview::Bash(_));
        let (review, target) = review.into_request(steering_target.clone());
        let result_state = Arc::clone(&self.result_state);
        let present = self.present_review.borrow_back(&env)?;
        let resolving = interaction.clone();
        let closing = interaction.clone();
        let cleanup = PreviewCleanup::default();
        let mut queued = queue.present(
            &env,
            context.get("signal")?,
            active.clone(),
            |signal| {
                let activation = self.activation(
                    &env,
                    signal,
                    interaction.clone(),
                    steering_target.clone(),
                    prefer_pinned,
                    cleanup.clone(),
                )?;
                bind_arguments(
                    &present,
                    FnArgs::from(((), review, context.to_unknown(), activation)),
                )?
                .create_ref()
            },
            move |outcome| outcome.queue_resolution(resolving.has_saved_approval()),
        )?;
        let cancellation = queued.cancellation;
        let pending = queued.result.finally(move |env| {
            closing.take_settlement();
            // A Pi rendering error must not change the permission outcome.
            let _ = cleanup.restore(env);
            Ok(())
        })?;
        pending.then(move |reply| {
            let mut outcome = reply.value.unwrap_or(TuiOutcome {
                allowed: Some(false),
                decision: ReviewDecision::Cancel,
                steering: None,
                pattern: None,
                scope: None,
            });
            outcome.allowed = Some(outcome.requested_allow());
            let saved = interaction.take_saved_approval();
            if matches!(outcome.decision, ReviewDecision::AllowPattern) {
                // The registered presenter reports intent, not what was saved.
                (outcome.pattern, outcome.scope) = match saved {
                    Some(saved) => (Some(saved.pattern), Some(saved.scope)),
                    None => (None, None),
                };
            }
            if !active() {
                return Ok(Some("Permission session is closed.".to_owned()));
            }
            let cause = cancellation
                .get()
                .unwrap_or(CancellationCause::PresenterCancelled);
            let denial = match target {
                ReviewTarget::Tool { cwd, subject } => {
                    outcome.settle(reply.env, &node, &cwd, &subject, cause)
                }
                ReviewTarget::Policy(warning) => warning.settle(
                    reply.env,
                    &node,
                    outcome.warning_outcome(cause),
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
    // The production presenter sends only intent; Rust sets this on settlement.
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

    fn warning_outcome(&self, cause: CancellationCause) -> WarningOutcome {
        match (self.allowed, &self.decision, &self.pattern, self.scope) {
            (Some(true), ReviewDecision::AllowOnce, None, None) => WarningOutcome::AllowOnce,
            (Some(false), ReviewDecision::Cancel, None, None) => WarningOutcome::Cancel(cause),
            _ => WarningOutcome::Deny,
        }
    }

    fn settle(
        &self,
        env: Env,
        node: &NodeHost,
        cwd: &str,
        subject: &ReviewedTarget,
        cause: CancellationCause,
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
        if matches!(self.decision, ReviewDecision::Cancel) {
            line["reason"] = cause.audit_reason().into();
        } else if let Some(steering) = &self.steering {
            line["steering"] = steering.as_str().into();
        }
        crate::audit::storage::append_permission_record(env, node, line);
        if matches!(self.decision, ReviewDecision::Cancel) {
            Some(subject.cancellation())
        } else if allowed {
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
