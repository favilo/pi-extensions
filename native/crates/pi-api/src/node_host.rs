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
    join: FunctionRef<FnArgs<(String, String)>, String>,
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
            dirname: source
                .get_named_property::<Function<String, String>>("dirname")?
                .create_ref()?,
            join: source
                .get_named_property::<Function<FnArgs<(String, String)>, String>>("join")?
                .create_ref()?,
            tmpdir: source
                .get_named_property::<Function<(), String>>("tmpdir")?
                .create_ref()?,
            mkdtemp: source
                .get_named_property::<Function<String, String>>("mkdtemp")?
                .create_ref()?,
            mkdir: source
                .get_named_property::<Function<PathOptions, Unknown<'static>>>("mkdir")?
                .create_ref()?,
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

    pub fn join(&self, env: &Env, base: String, name: &str) -> Result<String> {
        self.join
            .borrow_back(env)?
            .call(FnArgs::from((base, name.to_owned())))
    }

    pub fn tmpdir(&self, env: &Env) -> Result<String> {
        self.tmpdir.borrow_back(env)?.call(())
    }

    pub fn mkdtemp(&self, env: &Env, prefix: String) -> Result<String> {
        self.mkdtemp.borrow_back(env)?.call(prefix)
    }

    pub fn mkdir(&self, env: &Env, path: &str, recursive: bool) -> Result<()> {
        let mut options = Object::new(env)?;
        options.set_named_property("recursive", recursive)?;
        self.mkdir
            .borrow_back(env)?
            .call(FnArgs::from((path.to_owned(), options)))?;
        Ok(())
    }

    pub fn append_file(&self, env: &Env, path: &str, text: &str) -> Result<()> {
        self.append_file
            .borrow_back(env)?
            .call(FnArgs::from((path.to_owned(), text.to_owned())))
    }

    pub fn exists(&self, env: &Env, path: &str) -> Result<bool> {
        self.exists.borrow_back(env)?.call(path.to_owned())
    }

    pub fn link(&self, env: &Env, existing: &str, new: &str) -> Result<()> {
        self.link.borrow_back(env)?.call(strings(existing, new))
    }

    pub fn read_file(&self, env: &Env, path: &str, encoding: &str) -> Result<String> {
        self.read_file
            .borrow_back(env)?
            .call(strings(path, encoding))
    }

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

    pub fn write_file(&self, env: &Env, path: &str, text: &str) -> Result<()> {
        self.write_file.borrow_back(env)?.call(strings(path, text))
    }

    pub fn realpath(&self, env: &Env, path: &str) -> Result<String> {
        self.realpath.borrow_back(env)?.call(path.to_owned())
    }

    /// Check whether the directory entry itself exists, without following a symlink.
    pub fn entry_exists(&self, env: &Env, path: &str) -> Result<bool> {
        let mut options = Object::new(env)?;
        options.set_named_property("throwIfNoEntry", false)?;
        self.lstat
            .borrow_back(env)?
            .call(FnArgs::from((path.to_owned(), options)))
            .map(|stats| stats.is_some())
    }

    pub fn is_directory(&self, env: &Env, path: &str) -> Result<bool> {
        self.is_directory.borrow_back(env)?.call(path.to_owned())
    }

    pub fn readdir(&self, env: &Env, path: &str) -> Result<Vec<String>> {
        self.readdir.borrow_back(env)?.call(path.to_owned())
    }

    pub fn readlink(&self, env: &Env, path: &str) -> Result<String> {
        self.readlink.borrow_back(env)?.call(path.to_owned())
    }

    pub fn rename(&self, env: &Env, from: &str, to: &str) -> Result<()> {
        self.rename.borrow_back(env)?.call(strings(from, to))
    }

    pub fn symlink(&self, env: &Env, target: &str, path: &str) -> Result<()> {
        self.symlink.borrow_back(env)?.call(strings(target, path))
    }

    pub fn unlink(&self, env: &Env, path: &str) -> Result<()> {
        self.unlink.borrow_back(env)?.call(path.to_owned())
    }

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
            get: source
                .get_named_property::<Function<String, Option<String>>>("get")?
                .create_ref()?,
            homedir: host_function(source, "homedir")?,
        })
    }

    pub fn get(&self, env: &Env, name: &str) -> Result<Option<String>> {
        self.get.borrow_back(env)?.call(name.to_owned())
    }

    pub fn homedir(&self, env: &Env) -> Result<String> {
        self.homedir.borrow_back(env)?.call(())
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

    pub fn now_iso(&self, env: &Env) -> Result<String> {
        self.now_iso.borrow_back(env)?.call(())
    }

    pub fn parse_iso(&self, env: &Env, value: &str) -> Result<f64> {
        self.parse_iso.borrow_back(env)?.call(value.to_owned())
    }
}

pub struct NodeHost {
    file_system: NodeFileSystem,
    environment: NodeEnvironment,
    time: NodeTime,
}

impl NodeHost {
    pub fn from_host(source: &Object) -> Result<Self> {
        let file_system: Object = source.get_named_property("fileSystem")?;
        Ok(Self {
            file_system: NodeFileSystem::from_host(&file_system)?,
            environment: NodeEnvironment::from_host(&source.get_named_property("environment")?)?,
            time: NodeTime::from_host(&source.get_named_property("time")?)?,
        })
    }

    pub fn file_system(&self) -> &NodeFileSystem {
        &self.file_system
    }

    pub fn environment(&self) -> &NodeEnvironment {
        &self.environment
    }

    pub fn time(&self) -> &NodeTime {
        &self.time
    }
}
