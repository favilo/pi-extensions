//! Adapts registered permission reviews to Pi's RPC confirmation dialog.

use super::{
    BashReview, CustomReview, DestinationReview, PolicyWarning, ReviewTool, ReviewedTarget,
    WarningOutcome, review_id,
};
use crate::audit::storage::append_permission_record;
use crate::contract::PromptQueueDecision;
use crate::prompt::QueuedConfirmation;
use crate::tool_call::ToolCallId;
use napi::bindgen_prelude::{JsObjectValue, Object, PromiseRaw};
use napi::{Env, Result};
use pi_api::{NodeHost, ScopedPi};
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
    pub(super) fn prepare(context: &Object, review: DestinationReview) -> Option<Self> {
        let tool_call_id = ToolCallId::parse(&review.tool_call_id).ok()?;
        let session_id = ScopedPi::session_id(context).ok()?;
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

    pub(super) fn prepare_bash(context: &Object, review: BashReview) -> Option<Self> {
        Some(Self {
            confirmation: QueuedConfirmation {
                session_id: ScopedPi::session_id(context).ok()?,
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

    pub(super) fn prepare_custom(context: &Object, review: CustomReview) -> Option<Self> {
        Some(Self {
            confirmation: QueuedConfirmation {
                session_id: ScopedPi::session_id(context).ok()?,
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
        context: &Object,
        event: &Object,
        warning: PolicyWarning,
    ) -> Result<Option<Self>> {
        let (Some(tool_call_id), Ok(session_id)) =
            (review_id(event)?, ScopedPi::session_id(context))
        else {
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
        self.confirmation
            .present(env, ui, parent_signal, active.clone())?
            .then(move |reply| {
                let confirmed = reply.value == Some(PromptQueueDecision::Allow) && active();
                let denial = match self.target {
                    ReviewTarget::Policy(warning) => {
                        let outcome = match reply.value {
                            Some(PromptQueueDecision::Allow) if confirmed => {
                                WarningOutcome::AllowOnce
                            }
                            Some(PromptQueueDecision::Deny) if active() => WarningOutcome::Deny,
                            _ => WarningOutcome::Cancel,
                        };
                        warning.settle(reply.env, &node, outcome, None)
                    }
                    ReviewTarget::Tool { cwd, subject } => {
                        let decision = match reply.value {
                            Some(PromptQueueDecision::Allow) if confirmed => "allow_once",
                            Some(PromptQueueDecision::Deny) if active() => "deny",
                            _ => "cancel",
                        };
                        append_permission_record(
                            reply.env,
                            &node,
                            subject.audit_record(&cwd, decision),
                        );
                        (!confirmed).then(|| subject.denial())
                    }
                };
                Ok(denial)
            })
    }
}
