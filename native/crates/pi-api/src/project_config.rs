//! Pi-owned configuration and persisted project trust. Callers interpret the entry.

use napi::bindgen_prelude::{Function, FunctionRef, JsObjectValue, Object};
use napi::{Env, Result};

pub struct ProjectConfig {
    agent_dir: FunctionRef<(), String>,
    config_dir_name: String,
    trust_entry: FunctionRef<String, Option<Object<'static>>>,
}

pub struct ProjectTrustEntry {
    pub path: String,
    pub decision: bool,
}

impl ProjectConfig {
    /// Bind Pi's configuration accessors for an operation on the current host.
    ///
    /// # Errors
    /// Returns an error when a required host capability is absent or invalid.
    pub fn from_host(source: &Object) -> Result<Self> {
        let agent_dir: Function<(), String> = source.get_named_property("agentDir")?;
        let trust_entry: Function<String, Option<Object<'static>>> =
            source.get_named_property("trustEntry")?;
        Ok(Self {
            agent_dir: agent_dir.bind(*source)?.create_ref()?,
            config_dir_name: source.get_named_property("configDirName")?,
            trust_entry: trust_entry.bind(*source)?.create_ref()?,
        })
    }

    /// Get Pi’s active user configuration directory.
    ///
    /// # Errors
    /// Returns an error if the host cannot supply the directory.
    pub fn agent_dir(&self, env: &Env) -> Result<String> {
        self.agent_dir.borrow_back(env)?.call(())
    }

    #[must_use]
    pub fn config_dir_name(&self) -> &str {
        &self.config_dir_name
    }

    /// Return Pi’s persisted trust entry, if one exists for the directory.
    ///
    /// # Errors
    /// Returns an error if the host lookup fails or supplies an invalid entry.
    pub fn trust_entry(&self, env: &Env, cwd: &str) -> Result<Option<ProjectTrustEntry>> {
        let Some(entry) = self.trust_entry.borrow_back(env)?.call(cwd.to_owned())? else {
            return Ok(None);
        };
        Ok(Some(ProjectTrustEntry {
            path: entry.get_named_property("path")?,
            decision: entry.get_named_property("decision")?,
        }))
    }
}
