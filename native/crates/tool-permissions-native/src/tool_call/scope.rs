//! Resolve policy in nearest trusted project scope, then user scope.

use super::{
    ToolDecision,
    review::{PolicyWarning, WarningKind},
};
use crate::audit::storage::append_permission_record;
use crate::contract::PermissionDecision;
use crate::policy::ScopedPolicyError;
use crate::regress_worker::{PolicySource, ScopedPolicyOutcome, WorkerFailure};
use crate::rule_save::destination::PolicyScope;
use napi::{Env, bindgen_prelude::Object};
use pi_api::{NodeFileSystem, NodeHost, ProjectConfig};

const POLICY_FILE: &str = "permissions.toml";

pub(super) struct Scope<'a> {
    pub(super) env: &'a Env,
    pub(super) fs: &'a NodeFileSystem,
    pub(super) project: &'a ProjectConfig,
}

pub(super) enum ScopedDecision {
    Allow(PolicyScope),
    Deny(PolicyScope),
    Ask,
}

impl ScopedDecision {
    fn from_policy(decision: PermissionDecision, scope: PolicyScope) -> Self {
        match decision {
            PermissionDecision::Allow => Self::Allow(scope),
            PermissionDecision::Deny => Self::Deny(scope),
            PermissionDecision::Ask => Self::Ask,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub(super) enum PolicyError {
    #[error(transparent)]
    Host(#[from] napi::Error),
    #[error(transparent)]
    Evaluate(#[from] ScopedPolicyError),
    #[error(transparent)]
    Diagnostic(#[from] PolicyDiagnostic),
}

#[derive(Debug, thiserror::Error)]
#[error("Could not read permission policy at {path}: {source}")]
pub(super) struct PolicyDiagnostic {
    scope: PolicyScope,
    path: String,
    source: PolicyDiagnosticCause,
}

#[derive(Debug, thiserror::Error)]
enum PolicyDiagnosticCause {
    #[error(transparent)]
    Read(napi::Error),
    #[error("{0}")]
    InvalidPolicy(String),
}

impl PolicyDiagnostic {
    pub(super) fn block_headless(&self, env: Env, node: &NodeHost, cwd: &str) -> String {
        let reason = format!(
            "Blocked tool call: {}\n\nPath: {}",
            self.diagnostic(),
            self.path
        );
        append_permission_record(
            env,
            node,
            serde_json::json!({
                "tool": "permissions", "decision": "deny_policy_error", "cwd": cwd, "reason": reason,
            }),
        );
        reason
    }

    pub(super) fn scope(&self) -> PolicyScope {
        self.scope
    }

    fn diagnostic(&self) -> String {
        let scope = match self.scope {
            PolicyScope::Project => "Project",
            PolicyScope::User => "User",
        };
        let reason = match &self.source {
            PolicyDiagnosticCause::Read(error) => &error.reason,
            PolicyDiagnosticCause::InvalidPolicy(reason) => reason,
        };
        format!("{scope} permission policy could not be read: {reason}")
    }
}

impl PolicyDiagnostic {
    pub(super) fn into_decision(
        self,
        env: Env,
        node: &NodeHost,
        event: &Object,
        context: &Object,
        cwd: String,
        tui_available: bool,
    ) -> napi::Result<ToolDecision> {
        let has_ui = context.get::<bool>("hasUI")?;
        if has_ui == Some(false) {
            return Ok(ToolDecision::Deny(
                self.block_headless(env, node, &cwd).into(),
            ));
        }
        PolicyWarning {
            diagnostic: self.diagnostic(),
            cwd,
            path: self.path,
            kind: WarningKind::ScopedPolicy,
        }
        .into_review(event, context, tui_available)
    }
}

pub(super) struct PolicySnapshot {
    source: Option<String>,
    diagnostic: PolicyDiagnostic,
}

impl PolicySnapshot {
    pub(super) fn take_source(&mut self) -> PolicySource {
        PolicySource {
            source: self.source.take(),
        }
    }

    pub(super) fn scope(&self) -> PolicyScope {
        self.diagnostic.scope()
    }

    pub(super) fn into_diagnostic(self) -> PolicyDiagnostic {
        self.diagnostic
    }
}

pub(super) enum WorkerScopedDecision {
    Decision(ScopedDecision),
    Diagnostic(PolicyDiagnostic),
}

pub(super) fn worker_scope_decision(
    snapshots: Vec<PolicySnapshot>,
    outcome: &ScopedPolicyOutcome,
) -> Result<WorkerScopedDecision, WorkerFailure> {
    match outcome {
        ScopedPolicyOutcome::Decision {
            decision: PermissionDecision::Ask,
            scope_index: None,
        } => Ok(WorkerScopedDecision::Decision(ScopedDecision::Ask)),
        ScopedPolicyOutcome::Decision {
            decision: decision @ (PermissionDecision::Allow | PermissionDecision::Deny),
            scope_index: Some(index),
        } => {
            let scope = snapshots
                .get(*index as usize)
                .ok_or(WorkerFailure::Unavailable)?
                .scope();
            Ok(WorkerScopedDecision::Decision(ScopedDecision::from_policy(
                *decision, scope,
            )))
        }
        ScopedPolicyOutcome::Diagnostic { index } => snapshots
            .into_iter()
            .nth(*index as usize)
            .map(PolicySnapshot::into_diagnostic)
            .map(WorkerScopedDecision::Diagnostic)
            .ok_or(WorkerFailure::Unavailable),
        ScopedPolicyOutcome::Decision { .. } => Err(WorkerFailure::Unavailable),
    }
}

impl Scope<'_> {
    pub(super) fn decide(
        &self,
        cwd: &str,
        evaluate: impl Fn(&str) -> Result<PermissionDecision, ScopedPolicyError>,
    ) -> Result<ScopedDecision, PolicyError> {
        let project_decision =
            self.visit_project_policies(cwd, |path| -> Result<_, PolicyError> {
                let decision = self.read_policy(PolicyScope::Project, path, &evaluate)?;
                Ok((decision != PermissionDecision::Ask).then_some(decision))
            })?;
        if let Some(decision) = project_decision {
            return Ok(ScopedDecision::from_policy(decision, PolicyScope::Project));
        }
        self.read_policy(PolicyScope::User, self.user_policy_path()?, &evaluate)
            .map(|decision| ScopedDecision::from_policy(decision, PolicyScope::User))
    }

    pub(super) fn snapshots(&self, cwd: &str) -> napi::Result<Vec<PolicySnapshot>> {
        let mut sources = Vec::new();
        self.visit_project_policies(cwd, |path| -> napi::Result<Option<()>> {
            sources.extend(self.snapshot(PolicyScope::Project, path));
            Ok(None)
        })?;
        sources.extend(self.snapshot(PolicyScope::User, self.user_policy_path()?));
        Ok(sources)
    }

    fn visit_project_policies<T, E: From<napi::Error>>(
        &self,
        cwd: &str,
        mut visit: impl FnMut(String) -> Result<Option<T>, E>,
    ) -> Result<Option<T>, E> {
        let Some(entry) = self
            .project
            .trust_entry(self.env, cwd)?
            .filter(|entry| entry.decision)
        else {
            return Ok(None);
        };
        let trusted = self.fs.realpath(self.env, &entry.path)?;
        for directory in self.project_directories(cwd)? {
            let config = self
                .fs
                .join(self.env, directory, self.project.config_dir_name())?;
            let policy = self.fs.join(self.env, config, POLICY_FILE)?;
            if !self.fs.exists(self.env, &policy)? {
                continue;
            }
            let policy = self.fs.realpath(self.env, &policy)?;
            if self.is_inside(&policy, &trusted)?
                && let Some(decision) = visit(policy)?
            {
                return Ok(Some(decision));
            }
        }
        Ok(None)
    }

    fn snapshot(&self, scope: PolicyScope, path: String) -> Option<PolicySnapshot> {
        let (source, cause) = match self.fs.read_file_if_exists(self.env, &path, "utf8") {
            Ok(Some(source)) => (
                Some(source),
                PolicyDiagnosticCause::InvalidPolicy("Invalid permission policy".into()),
            ),
            Ok(None) => return None,
            Err(error) => (None, PolicyDiagnosticCause::Read(error)),
        };
        Some(PolicySnapshot {
            source,
            diagnostic: PolicyDiagnostic {
                scope,
                path,
                source: cause,
            },
        })
    }

    pub(super) fn user_policy_path(&self) -> napi::Result<String> {
        self.fs
            .join(self.env, self.project.agent_dir(self.env)?, POLICY_FILE)
    }

    fn project_directories(&self, cwd: &str) -> napi::Result<Vec<String>> {
        let mut directories = vec![cwd.to_owned()];
        let mut current = cwd.to_owned();
        loop {
            for marker in [".git", ".jj"] {
                let marker = self.fs.join(self.env, current.clone(), marker)?;
                if self.fs.exists(self.env, &marker)? {
                    return Ok(directories);
                }
            }
            let parent = self.fs.dirname(self.env, &current)?;
            if parent == current {
                directories.truncate(1);
                return Ok(directories);
            }
            directories.push(parent.clone());
            current = parent;
        }
    }

    fn is_inside(&self, path: &str, trusted: &str) -> napi::Result<bool> {
        let mut current = path.to_owned();
        while current != trusted {
            let parent = self.fs.dirname(self.env, &current)?;
            if parent == current {
                return Ok(false);
            }
            if parent == trusted {
                // Match the existing scope check, which rejects relative paths beginning with '..'.
                return Ok(current.strip_prefix(trusted).is_some_and(|child| {
                    !child.trim_start_matches(['/', '\\']).starts_with("..")
                }));
            }
            current = parent;
        }
        Ok(true)
    }

    fn read_policy(
        &self,
        scope: PolicyScope,
        path: String,
        evaluate: &impl Fn(&str) -> Result<PermissionDecision, ScopedPolicyError>,
    ) -> Result<PermissionDecision, PolicyError> {
        let source = match self.fs.read_file_if_exists(self.env, &path, "utf8") {
            Ok(Some(source)) => source,
            Ok(None) => return Ok(PermissionDecision::Ask),
            Err(error) => {
                return Err(PolicyDiagnostic {
                    scope,
                    path,
                    source: PolicyDiagnosticCause::Read(error),
                }
                .into());
            }
        };
        let reason = match evaluate(&source) {
            Ok(decision) => return Ok(decision),
            Err(error) => error.into_configuration_diagnostic()?,
        };
        Err(PolicyDiagnostic {
            scope,
            path,
            source: PolicyDiagnosticCause::InvalidPolicy(reason),
        }
        .into())
    }
}
