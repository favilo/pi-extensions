//! Permission audit storage policy. Node supplies the filesystem primitives.

use jiff::{Timestamp, tz::TimeZone};
use napi::{Env, Result};
use pi_api::NodeHost;

const CURRENT_LOG: &str = "audit.log";
const RETENTION_DAYS: f64 = 7.0;
const MILLIS_PER_DAY: f64 = 86_400_000.0;

struct AuditStorage<'a> {
    env: &'a Env,
    node: &'a NodeHost,
    directory: String,
    target: String,
    target_name: String,
    legacy: String,
    date: &'a str,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum AuditStorageError {
    #[error("The host clock did not return an ISO timestamp: {0}")]
    InvalidTimestamp(#[from] jiff::Error),
    #[error(transparent)]
    Host(#[from] napi::Error),
    #[error("Could not write permission audit fallback: {0}")]
    Write(napi::Error),
}

pub(crate) fn append_permission_record(env: Env, node: &NodeHost, mut line: serde_json::Value) {
    let Some(record) = line.as_object_mut() else {
        return;
    };
    let (Ok(now), Ok(home)) = (node.time().now_iso(env), node.environment().homedir(env)) else {
        return;
    };
    record.insert("time".into(), now.as_str().into());
    let _ = append(env, node, &home, &now, &line.to_string());
}

pub(crate) fn append(
    env: Env,
    node: &NodeHost,
    home: &str,
    now: &str,
    line: &str,
) -> std::result::Result<(), AuditStorageError> {
    let date = now
        .parse::<Timestamp>()?
        .to_zoned(TimeZone::UTC)
        .date()
        .to_string();
    let fs = node.file_system();
    let directory = fs.join(
        &env,
        fs.join(&env, home.to_owned(), ".pi")?,
        "tool-permissions",
    )?;
    let legacy_directory = fs.join(&env, fs.join(&env, home.to_owned(), ".config")?, "pi")?;
    let target_name = format!("audit-{date}.log");
    let storage = AuditStorage {
        env: &env,
        node,
        target: fs.join(&env, directory.clone(), &target_name)?,
        legacy: fs.join(&env, legacy_directory, CURRENT_LOG)?,
        directory,
        target_name,
        date: &date,
    };
    storage.append(&format!("{}\n", line.strip_suffix('\n').unwrap_or(line)))
}

impl AuditStorage<'_> {
    fn append(&self, payload: &str) -> std::result::Result<(), AuditStorageError> {
        if let Err(error) = self.append_dated(payload) {
            eprintln!(
                "Warning: Could not write permission audit log at {}: {}",
                self.target, error.reason
            );
            if let Err(error) = self.append_legacy(payload) {
                eprintln!(
                    "Warning: Could not write permission audit fallback: {}",
                    error.reason
                );
                return Err(AuditStorageError::Write(error));
            }
            return Ok(());
        }
        if let Err(error) = self.ensure_current_alias() {
            eprintln!(
                "Warning: Could not update current permission audit alias at {}: {}",
                self.directory, error.reason
            );
        }
        if let Err(error) = self.prune_expired() {
            eprintln!(
                "Warning: Could not rotate permission audit logs at {}: {}",
                self.directory, error.reason
            );
        }
        Ok(())
    }

    fn append_dated(&self, payload: &str) -> Result<()> {
        let fs = self.node.file_system();
        fs.mkdir(self.env, &self.directory, true)?;
        self.migrate_legacy()?;
        fs.append_file(self.env, &self.target, payload)
    }

    fn append_legacy(&self, payload: &str) -> Result<()> {
        let fs = self.node.file_system();
        let parent = fs.dirname(self.env, &self.legacy)?;
        fs.mkdir(self.env, &parent, true)?;
        fs.append_file(self.env, &self.legacy, payload)
    }

    fn migrate_legacy(&self) -> Result<()> {
        let fs = self.node.file_system();
        if !fs.exists(self.env, &self.legacy)? {
            return Ok(());
        }
        if !fs.exists(self.env, &self.target)? {
            return fs.rename(self.env, &self.legacy, &self.target);
        }
        let legacy = fs.read_file(self.env, &self.legacy, "utf8")?;
        let current = fs.read_file(self.env, &self.target, "utf8")?;
        if !legacy.is_empty() && !current.contains(&legacy) {
            fs.append_file(self.env, &self.target, &legacy)?;
        }
        fs.unlink(self.env, &self.legacy)
    }

    fn ensure_current_alias(&self) -> Result<()> {
        let fs = self.node.file_system();
        let alias = fs.join(self.env, self.directory.clone(), CURRENT_LOG)?;
        if fs
            .readlink(self.env, &alias)
            .is_ok_and(|name| name == self.target_name)
        {
            return Ok(());
        }
        fs.rm(self.env, &alias, true, false)?;
        if fs.symlink(self.env, &self.target_name, &alias).is_err() {
            fs.link(self.env, &self.target, &alias)?;
        }
        Ok(())
    }

    fn prune_expired(&self) -> Result<()> {
        let fs = self.node.file_system();
        let time = self.node.time();
        let today = time.parse_iso(*self.env, &format!("{}T00:00:00.000Z", self.date))?;
        for name in fs.readdir(self.env, &self.directory)? {
            let Some(date) = name
                .strip_prefix("audit-")
                .and_then(|name| name.strip_suffix(".log"))
            else {
                continue;
            };
            if !is_date(date) {
                continue;
            }
            let date = time.parse_iso(*self.env, &format!("{date}T00:00:00.000Z"))?;
            if ((today - date) / MILLIS_PER_DAY).floor() > RETENTION_DAYS {
                fs.unlink(self.env, &fs.join(self.env, self.directory.clone(), &name)?)?;
            }
        }
        Ok(())
    }
}

fn is_date(date: &str) -> bool {
    date.len() == 10
        && date.bytes().enumerate().all(|(index, byte)| match index {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}
