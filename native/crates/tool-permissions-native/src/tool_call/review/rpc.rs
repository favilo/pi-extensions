//! Adapts registered permission reviews to Pi's RPC confirmation dialog.

use super::{
    BashReview, CustomReview, DestinationReview, PolicyWarning, ReviewTool, ReviewedTarget,
    WarningOutcome, review_id,
};
use crate::audit::storage::append_permission_record;
use crate::prompt::{CancellationCause, QueuedConfirmation};
use crate::tool_call::ToolCallId;
use napi::bindgen_prelude::{JsObjectValue, Object, PromiseRaw};
use napi::{Env, Result};
use pi_api::NodeHost;
use std::rc::Rc;

pub(crate) struct RpcReview {
    confirmation: QueuedConfirmation,
    target: ReviewTarget,
}

enum ReviewTarget {
    Tool {
        cwd: String,
        subject: ReviewedTarget,
    },
    Policy(PolicyWarning),
}

impl RpcReview {
    pub(super) fn prepare(session_id: String, review: DestinationReview) -> Option<Self> {
        let tool_call_id = ToolCallId::parse(&review.tool_call_id).ok()?;
        let body = match review.sticky_header {
            Some(header) => format!("{header}\n\n{}", review.body),
            None => review.body,
        };
        Some(Self {
            confirmation: QueuedConfirmation {
                session_id,
                tool_call_id,
                title: review.title,
                body,
            },
            target: ReviewTarget::Tool {
                cwd: review.cwd,
                subject: ReviewedTarget::Path {
                    path: review.path,
                    tool: review.tool_name.unwrap_or(ReviewTool::Write),
                },
            },
        })
    }

    pub(super) fn prepare_bash(session_id: String, review: BashReview) -> Option<Self> {
        Some(Self {
            confirmation: QueuedConfirmation {
                session_id,
                tool_call_id: ToolCallId::parse(&review.tool_call_id).ok()?,
                title: review.title,
                body: review.body,
            },
            target: ReviewTarget::Tool {
                cwd: review.cwd,
                subject: ReviewedTarget::Command(review.command),
            },
        })
    }

    pub(super) fn prepare_custom(session_id: String, review: CustomReview) -> Option<Self> {
        Some(Self {
            confirmation: QueuedConfirmation {
                session_id,
                tool_call_id: ToolCallId::parse(&review.tool_call_id).ok()?,
                title: review.title,
                body: review.body,
            },
            target: ReviewTarget::Tool {
                cwd: review.cwd,
                subject: ReviewedTarget::Custom {
                    name: review.custom_tool,
                    allow_rule_save: false,
                },
            },
        })
    }

    pub(super) fn prepare_policy_warning(
        session_id: String,
        event: &Object,
        warning: PolicyWarning,
    ) -> Result<Option<Self>> {
        let Some(tool_call_id) = review_id(event)? else {
            return Ok(None);
        };
        Ok(Some(Self {
            confirmation: QueuedConfirmation {
                session_id,
                tool_call_id,
                title: warning.title().to_owned(),
                body: warning.body(),
            },
            target: ReviewTarget::Policy(warning),
        }))
    }

    pub(crate) fn present(
        self,
        env: Env,
        context: &Object,
        node: Rc<NodeHost>,
        active: impl Fn() -> bool + Clone + 'static,
    ) -> Result<PromiseRaw<'static, Option<String>>> {
        let ui = context.get_named_property("ui")?;
        let parent_signal = context.get("signal")?;
        let pending = self
            .confirmation
            .present(env, ui, parent_signal, active.clone())?;
        let cancellation = pending.cancellation;
        pending.result.then(move |reply| {
            let outcome = match (reply.value, active()) {
                (Some(true), true) => WarningOutcome::AllowOnce,
                (Some(false), true) => WarningOutcome::Deny,
                (_, false) => WarningOutcome::Cancel(
                    cancellation
                        .get()
                        .filter(|cause| !matches!(cause, CancellationCause::UnverifiedSettlement))
                        .unwrap_or(CancellationCause::SessionClosed),
                ),
                (None, true) => WarningOutcome::Cancel(
                    cancellation
                        .get()
                        .unwrap_or(CancellationCause::UnverifiedSettlement),
                ),
            };
            let denial = match self.target {
                ReviewTarget::Policy(warning) => warning.settle(reply.env, &node, outcome, None),
                ReviewTarget::Tool { cwd, subject } => {
                    let (decision, blocked) = match outcome {
                        WarningOutcome::AllowOnce => ("allow_once", None),
                        WarningOutcome::Deny => ("deny", Some(subject.denial())),
                        WarningOutcome::Cancel(_) => ("cancel", Some(subject.cancellation())),
                    };
                    let mut line = subject.audit_record(&cwd, decision);
                    if let WarningOutcome::Cancel(cause) = outcome {
                        line["reason"] = cause.audit_reason().into();
                    }
                    append_permission_record(reply.env, &node, line);
                    blocked
                }
            };
            Ok(denial)
        })
    }
}
