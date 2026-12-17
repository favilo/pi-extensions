//! Resolve user and project policy destinations from Pi configuration and host filesystem facts.

use napi::Env;
use napi_derive::napi;
use pi_api::{NodeFileSystem, ProjectConfig};

const POLICY_FILE: &str = "permissions.toml";

#[napi(string_enum = "snake_case")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolicyScope {
    User,
    Project,
}

impl std::fmt::Display for PolicyScope {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl PolicyScope {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Project => "project",
        }
    }

    pub(crate) fn resolve(
        self,
        env: Env,
        fs: &NodeFileSystem,
        project: &ProjectConfig,
        cwd: &str,
    ) -> Result<String, TargetError> {
        match self {
            Self::User => Ok(fs.join(&env, project.agent_dir(&env)?, POLICY_FILE)?),
            Self::Project => local_target(env, fs, project, cwd)
                .ok()
                .flatten()
                .ok_or(TargetError::Untrusted),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum TargetError {
    #[error("Local permissions cannot be edited because this directory is not trusted.")]
    Untrusted,
    #[error(transparent)]
    Host(#[from] napi::Error),
}

fn local_target(
    env: Env,
    fs: &NodeFileSystem,
    project: &ProjectConfig,
    cwd: &str,
) -> napi::Result<Option<String>> {
    let cwd = fs.realpath(&env, cwd)?;
    let Some(entry) = project
        .trust_entry(&env, &cwd)?
        .filter(|entry| entry.decision)
    else {
        return Ok(None);
    };
    let trusted = fs.realpath(&env, &entry.path)?;
    let directory = resolve_child(env, fs, &cwd, project.config_dir_name())?;
    let target = resolve_child(env, fs, &directory, POLICY_FILE)?;
    Ok(is_within(env, fs, &target, &trusted)?.then_some(target))
}

fn resolve_child(env: Env, fs: &NodeFileSystem, parent: &str, name: &str) -> napi::Result<String> {
    let path = fs.join(&env, parent.to_owned(), name)?;
    match fs.realpath(&env, &path) {
        Ok(resolved) => Ok(resolved),
        // If the entry exists but cannot be resolved, it is not safe to create or open it.
        Err(error) if fs.entry_exists(&env, &path)? => Err(error),
        Err(_) => Ok(path),
    }
}

fn is_within(env: Env, fs: &NodeFileSystem, path: &str, trusted: &str) -> napi::Result<bool> {
    let mut current = path.to_owned();
    loop {
        if current == trusted {
            return Ok(true);
        }
        let parent = fs.dirname(&env, &current)?;
        if parent == current {
            return Ok(false);
        }
        current = parent;
    }
}
