//! Adapts Rust-owned reviews to the shared Pi TUI presenter during migration.

use super::ToolCallId;
use super::export_review::{DestinationReview, PolicyWarning, ReviewTool, WarningOutcome};
use crate::rule_save::destination::PolicyScope;
use napi::bindgen_prelude::{Either, FnArgs, Function, FunctionRef, Object, PromiseRaw, Unknown};
use napi::{Env, JsValue, Result};
use napi_derive::napi;
use pi_api::NodeHost;
use std::rc::Rc;

type ReviewArguments = FnArgs<(
    Either<DestinationReview, PolicyWarningReview>,
    Unknown<'static>,
)>;
type ReviewPromise = PromiseRaw<'static, TuiOutcome>;

pub(crate) struct TuiPresenter(FunctionRef<ReviewArguments, ReviewPromise>);

pub(crate) enum TuiReview {
    Destination(DestinationReview),
    Policy {
        id: ToolCallId,
        warning: PolicyWarning,
    },
}

enum ReviewTarget {
    Destination {
        cwd: String,
        path: String,
        tool: ReviewTool,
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
    fn into_request(self) -> (Either<DestinationReview, PolicyWarningReview>, ReviewTarget) {
        match self {
            Self::Destination(review) => {
                let target = ReviewTarget::Destination {
                    cwd: review.cwd.clone(),
                    path: review.path.clone(),
                    tool: review.tool_name.unwrap_or(ReviewTool::Write),
                };
                (Either::A(review), target)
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
                (Either::B(review), ReviewTarget::Policy(warning))
            }
        }
    }
}

impl TuiPresenter {
    pub(crate) fn from_bridge(source: Object) -> Result<Option<Self>> {
        let Some(present) =
            source.get::<Function<ReviewArguments, ReviewPromise>>("presentPermissionReview")?
        else {
            return Ok(None);
        };
        Ok(Some(Self(present.bind(source)?.create_ref()?)))
    }

    pub(crate) fn present(
        &self,
        env: Env,
        review: TuiReview,
        context: Object<'static>,
        node: Rc<NodeHost>,
        active: impl Fn() -> bool + 'static,
    ) -> Result<PromiseRaw<'static, Option<String>>> {
        let (review, target) = review.into_request();
        self.0
            .borrow_back(&env)?
            .call(FnArgs::from((review, context.to_unknown())))?
            .then(move |reply| {
                if !active() {
                    return Ok(Some("Permission session is closed.".to_owned()));
                }
                Ok(match target {
                    ReviewTarget::Destination { cwd, path, tool } => {
                        reply.value.settle(reply.env, &node, &cwd, &path, tool)
                    }
                    ReviewTarget::Policy(warning) => {
                        let outcome = reply.value.warning_outcome();
                        warning.settle(reply.env, &node, outcome, reply.value.steering.as_deref())
                    }
                })
            })
    }
}

#[napi(object)]
pub(crate) struct TuiOutcome {
    pub allowed: bool,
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
    fn warning_outcome(&self) -> WarningOutcome {
        match (self.allowed, &self.decision, &self.pattern, self.scope) {
            (true, ReviewDecision::AllowOnce, None, None) => WarningOutcome::AllowOnce,
            (false, ReviewDecision::Cancel, None, None) => WarningOutcome::Cancel,
            _ => WarningOutcome::Deny,
        }
    }

    fn settle(
        self,
        env: Env,
        node: &NodeHost,
        cwd: &str,
        path: &str,
        tool: ReviewTool,
    ) -> Option<String> {
        let (allowed, label) = match (
            self.allowed,
            self.decision,
            self.pattern.as_ref(),
            self.scope,
        ) {
            (true, ReviewDecision::AllowOnce, None, None) => (true, "allow_once"),
            (true, ReviewDecision::AllowPattern, Some(_), Some(_)) => (true, "allow_pattern"),
            (false, ReviewDecision::Deny, None, None) => (false, "deny"),
            (false, ReviewDecision::Cancel, None, None) => (false, "cancel"),
            _ => {
                return Some(format!(
                    "Could not verify {} permission review.",
                    tool.name()
                ));
            }
        };
        let mut line =
            serde_json::json!({"tool": tool.name(), "decision": label, "cwd": cwd, "path": path});
        if let (Some(pattern), Some(scope)) = (self.pattern, self.scope) {
            line["pattern"] = pattern.into();
            line["scope"] = match scope {
                PolicyScope::User => "user",
                PolicyScope::Project => "project",
            }
            .into();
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
                    Some(steering) => format!("{} (reason: {steering})", tool.denial()),
                    None => tool.denial(),
                },
            )
        }
    }
}
