//! Narrow filesystem callbacks the extension asks JavaScript to perform.
//!
//! Path checks stay in Rust. The host supplies the syscall.

use crate::NodeFileSystem;
use napi::Env;

/// Host operations a WASM path check may request.
pub trait PathHost {
    /// # Errors
    /// The host cannot resolve the path.
    fn realpath(&self, path: &str) -> Result<String, String>;
    /// # Errors
    /// The host cannot open or read the file as text.
    fn read_to_string(&self, path: &str) -> Result<String, String>;
    fn is_dir(&self, path: &str) -> bool;
}

/// Exposes the filesystem operations path checks need from the shared `NodeHost`.
pub struct NodePathHost<'a> {
    env: &'a Env,
    file_system: &'a NodeFileSystem,
}

impl<'a> NodePathHost<'a> {
    #[must_use]
    pub fn new(env: &'a Env, file_system: &'a NodeFileSystem) -> Self {
        Self { env, file_system }
    }
}

impl PathHost for NodePathHost<'_> {
    fn realpath(&self, path: &str) -> Result<String, String> {
        self.file_system
            .realpath(self.env, path)
            .map_err(|error| error.to_string())
    }

    fn read_to_string(&self, path: &str) -> Result<String, String> {
        self.file_system
            .read_file(self.env, path, "utf8")
            .map_err(|error| error.to_string())
    }

    fn is_dir(&self, path: &str) -> bool {
        self.file_system
            .is_directory(self.env, path)
            .unwrap_or(false)
    }
}
