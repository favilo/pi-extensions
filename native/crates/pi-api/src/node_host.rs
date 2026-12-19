//! Generic Node-host operations unavailable to WASI.
//!
//! Rust owns policy and interpretation. JavaScript performs only the
//! platform-specific process and filesystem calls.

use napi::bindgen_prelude::{
    FnArgs, Function, FunctionRef, JsObjectValue, JsValuesTupleIntoVec, Object, Unknown,
};
use napi::{Env, Result};

type PathOptions = FnArgs<(String, Object<'static>)>;
type TwoStrings = FnArgs<(String, String)>;

pub struct NodeFileSystem {
    dirname: FunctionRef<String, String>,
    join: FunctionRef<TwoStrings, String>,
    relative: FunctionRef<TwoStrings, String>,
    tmpdir: FunctionRef<(), String>,
    mkdtemp: FunctionRef<String, String>,
    mkdir: FunctionRef<PathOptions, Unknown<'static>>,
    append_file: FunctionRef<TwoStrings, ()>,
    exists: FunctionRef<String, bool>,
    link: FunctionRef<TwoStrings, ()>,
    read_file: FunctionRef<TwoStrings, String>,
    read_file_if_exists: FunctionRef<TwoStrings, Option<String>>,
    write_file: FunctionRef<TwoStrings, ()>,
    realpath: FunctionRef<String, String>,
    lstat: FunctionRef<PathOptions, Option<Object<'static>>>,
    is_directory: FunctionRef<String, bool>,
    readdir: FunctionRef<String, Vec<String>>,
    readlink: FunctionRef<String, String>,
    rename: FunctionRef<TwoStrings, ()>,
    rm: FunctionRef<PathOptions, ()>,
    symlink: FunctionRef<TwoStrings, ()>,
    unlink: FunctionRef<String, ()>,
}

impl NodeFileSystem {
    fn from_host(source: &Object) -> Result<Self> {
        Ok(Self {
            dirname: host_function(source, "dirname")?,
            join: host_function(source, "join")?,
            relative: host_function(source, "relative")?,
            tmpdir: host_function(source, "tmpdir")?,
            mkdtemp: host_function(source, "mkdtemp")?,
            mkdir: host_function(source, "mkdir")?,
            append_file: host_function(source, "appendFile")?,
            exists: host_function(source, "exists")?,
            link: host_function(source, "link")?,
            read_file: host_function(source, "readFile")?,
            read_file_if_exists: host_function(source, "readFileIfExists")?,
            write_file: host_function(source, "writeFile")?,
            realpath: host_function(source, "realpath")?,
            lstat: host_function(source, "lstat")?,
            is_directory: host_function(source, "isDirectory")?,
            readdir: host_function(source, "readdir")?,
            readlink: host_function(source, "readlink")?,
            rename: host_function(source, "rename")?,
            rm: host_function(source, "rm")?,
            symlink: host_function(source, "symlink")?,
            unlink: host_function(source, "unlink")?,
        })
    }

    /// Find the parent with the host’s path syntax, not WASI’s Unix syntax.
    ///
    /// # Errors
    /// Returns an error when the host function cannot be called.
    pub fn dirname(&self, env: &Env, path: &str) -> Result<String> {
        self.dirname.borrow_back(env)?.call(path.to_owned())
    }

    /// # Errors
    /// The host cannot join the supplied path components.
    pub fn join(&self, env: &Env, base: String, name: &str) -> Result<String> {
        self.join
            .borrow_back(env)?
            .call(FnArgs::from((base, name.to_owned())))
    }

    /// Compute a relative path using the host platform’s path syntax.
    ///
    /// # Errors
    /// The host function cannot be called or returns an invalid result.
    pub fn relative(&self, env: &Env, base: &str, path: &str) -> Result<String> {
        self.relative.borrow_back(env)?.call(strings(base, path))
    }

    /// # Errors
    /// The host cannot report its temporary directory.
    pub fn tmpdir(&self, env: &Env) -> Result<String> {
        self.tmpdir.borrow_back(env)?.call(())
    }

    /// # Errors
    /// The host cannot create a temporary directory for the prefix.
    pub fn mkdtemp(&self, env: &Env, prefix: String) -> Result<String> {
        self.mkdtemp.borrow_back(env)?.call(prefix)
    }

    /// # Errors
    /// The host cannot create the directory or marshal its options.
    pub fn mkdir(&self, env: &Env, path: &str, recursive: bool) -> Result<()> {
        let mut options = Object::new(env)?;
        options.set_named_property("recursive", recursive)?;
        self.mkdir
            .borrow_back(env)?
            .call(FnArgs::from((path.to_owned(), options)))?;
        Ok(())
    }

    /// # Errors
    /// The host cannot open or append to the file.
    pub fn append_file(&self, env: &Env, path: &str, text: &str) -> Result<()> {
        self.append_file
            .borrow_back(env)?
            .call(FnArgs::from((path.to_owned(), text.to_owned())))
    }

    /// # Errors
    /// The host existence check cannot be invoked or returns an invalid result.
    pub fn exists(&self, env: &Env, path: &str) -> Result<bool> {
        self.exists.borrow_back(env)?.call(path.to_owned())
    }

    /// # Errors
    /// The host cannot create the hard link.
    pub fn link(&self, env: &Env, existing: &str, new: &str) -> Result<()> {
        self.link.borrow_back(env)?.call(strings(existing, new))
    }

    /// # Errors
    /// The host cannot open or decode the file.
    pub fn read_file(&self, env: &Env, path: &str, encoding: &str) -> Result<String> {
        self.read_file
            .borrow_back(env)?
            .call(strings(path, encoding))
    }

    /// # Errors
    /// The host cannot read the file for a reason other than a missing entry.
    pub fn read_file_if_exists(
        &self,
        env: &Env,
        path: &str,
        encoding: &str,
    ) -> Result<Option<String>> {
        self.read_file_if_exists
            .borrow_back(env)?
            .call(strings(path, encoding))
    }

    /// # Errors
    /// The host cannot open or write the file.
    pub fn write_file(&self, env: &Env, path: &str, text: &str) -> Result<()> {
        self.write_file.borrow_back(env)?.call(strings(path, text))
    }

    /// # Errors
    /// The host cannot resolve the path, for example if an entry is missing.
    pub fn realpath(&self, env: &Env, path: &str) -> Result<String> {
        self.realpath.borrow_back(env)?.call(path.to_owned())
    }

    /// Check whether the directory entry itself exists, without following a symlink.
    ///
    /// # Errors
    /// The host cannot inspect the entry for a reason other than it being missing.
    pub fn entry_exists(&self, env: &Env, path: &str) -> Result<bool> {
        let mut options = Object::new(env)?;
        options.set_named_property("throwIfNoEntry", false)?;
        self.lstat
            .borrow_back(env)?
            .call(FnArgs::from((path.to_owned(), options)))
            .map(|stats| stats.is_some())
    }

    /// # Errors
    /// The host cannot invoke the directory check or returns an invalid result.
    pub fn is_directory(&self, env: &Env, path: &str) -> Result<bool> {
        self.is_directory.borrow_back(env)?.call(path.to_owned())
    }

    /// # Errors
    /// The host cannot read the directory.
    pub fn readdir(&self, env: &Env, path: &str) -> Result<Vec<String>> {
        self.readdir.borrow_back(env)?.call(path.to_owned())
    }

    /// # Errors
    /// The host cannot read the symlink target.
    pub fn readlink(&self, env: &Env, path: &str) -> Result<String> {
        self.readlink.borrow_back(env)?.call(path.to_owned())
    }

    /// # Errors
    /// The host cannot move the filesystem entry.
    pub fn rename(&self, env: &Env, from: &str, to: &str) -> Result<()> {
        self.rename.borrow_back(env)?.call(strings(from, to))
    }

    /// # Errors
    /// The host cannot create the symbolic link.
    pub fn symlink(&self, env: &Env, target: &str, path: &str) -> Result<()> {
        self.symlink.borrow_back(env)?.call(strings(target, path))
    }

    /// # Errors
    /// The host cannot unlink the filesystem entry.
    pub fn unlink(&self, env: &Env, path: &str) -> Result<()> {
        self.unlink.borrow_back(env)?.call(path.to_owned())
    }

    /// # Errors
    /// The host cannot remove the entry or marshal the removal options.
    pub fn rm(&self, env: &Env, path: &str, force: bool, recursive: bool) -> Result<()> {
        let mut options = Object::new(env)?;
        options.set_named_property("force", force)?;
        options.set_named_property("recursive", recursive)?;
        self.rm
            .borrow_back(env)?
            .call(FnArgs::from((path.to_owned(), options)))
    }
}

fn strings(first: &str, second: &str) -> TwoStrings {
    FnArgs::from((first.to_owned(), second.to_owned()))
}

fn host_function<Args: JsValuesTupleIntoVec, Return>(
    source: &Object,
    name: &str,
) -> Result<FunctionRef<Args, Return>> {
    source
        .get_named_property::<Function<Args, Return>>(name)?
        .create_ref()
}

pub struct NodeEnvironment {
    get: FunctionRef<String, Option<String>>,
    homedir: FunctionRef<(), String>,
}

impl NodeEnvironment {
    fn from_host(source: &Object) -> Result<Self> {
        Ok(Self {
            get: host_function(source, "get")?,
            homedir: host_function(source, "homedir")?,
        })
    }

    /// # Errors
    /// The host cannot read the environment variable or returns an invalid result.
    pub fn get(&self, env: Env, name: &str) -> Result<Option<String>> {
        self.get.borrow_back(&env)?.call(name.to_owned())
    }

    /// # Errors
    /// The host cannot report a home directory.
    pub fn homedir(&self, env: Env) -> Result<String> {
        self.homedir.borrow_back(&env)?.call(())
    }
}

pub struct NodeTime {
    now_iso: FunctionRef<(), String>,
    parse_iso: FunctionRef<String, f64>,
}

impl NodeTime {
    fn from_host(source: &Object) -> Result<Self> {
        Ok(Self {
            now_iso: host_function(source, "nowIso")?,
            parse_iso: host_function(source, "parseIso")?,
        })
    }

    /// # Errors
    /// The host cannot supply the current time as a string.
    pub fn now_iso(&self, env: Env) -> Result<String> {
        self.now_iso.borrow_back(&env)?.call(())
    }

    /// # Errors
    /// The host cannot invoke timestamp parsing or returns a nonnumeric result.
    pub fn parse_iso(&self, env: Env, value: &str) -> Result<f64> {
        self.parse_iso.borrow_back(&env)?.call(value.to_owned())
    }
}

pub struct NodeHost {
    file_system: NodeFileSystem,
    environment: NodeEnvironment,
    time: NodeTime,
}

impl NodeHost {
    /// # Errors
    /// A required filesystem, environment, or clock callback is missing or invalid.
    pub fn from_host(source: &Object) -> Result<Self> {
        let file_system: Object = source.get_named_property("fileSystem")?;
        Ok(Self {
            file_system: NodeFileSystem::from_host(&file_system)?,
            environment: NodeEnvironment::from_host(&source.get_named_property("environment")?)?,
            time: NodeTime::from_host(&source.get_named_property("time")?)?,
        })
    }

    #[must_use]
    pub fn file_system(&self) -> &NodeFileSystem {
        &self.file_system
    }

    #[must_use]
    pub fn environment(&self) -> &NodeEnvironment {
        &self.environment
    }

    #[must_use]
    pub fn time(&self) -> &NodeTime {
        &self.time
    }
}
