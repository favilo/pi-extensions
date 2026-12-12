//! Prepare the complete write preview before presentation.

use napi::{Env, Result};
use pi_api::{EditContents, NodeFileSystem, TextDiff};

const CONTEXT_LINES: u32 = 3;

pub(super) fn prepare_write_preview(
    env: Env,
    fs: &NodeFileSystem,
    formatter: Option<&TextDiff>,
    path: &str,
    input: &serde_json::Value,
) -> Result<Option<String>> {
    let Some(content) = input.get("content").and_then(serde_json::Value::as_str) else {
        return Ok(None);
    };
    let original = fs.read_file(&env, path, "utf8").unwrap_or_default();
    prepare_text_preview(env, formatter, path, original, content)
}

pub(super) fn prepare_edit_preview(
    env: Env,
    formatter: Option<&TextDiff>,
    path: &str,
    contents: &EditContents,
) -> Result<Option<String>> {
    let normalize = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
    prepare_text_preview(
        env,
        formatter,
        path,
        normalize(&contents.before),
        &normalize(&contents.after),
    )
}

fn prepare_text_preview(
    env: Env,
    formatter: Option<&TextDiff>,
    path: &str,
    original: String,
    content: &str,
) -> Result<Option<String>> {
    if original == content {
        return Ok(Some(format!(
            "Path: {path}\n\nNo content changes detected."
        )));
    }
    let Some(formatter) = formatter else {
        return Ok(None);
    };
    let diff = formatter.generate(&env, original, content, CONTEXT_LINES)?;
    let rendered = formatter.render(&env, diff, path)?;
    Ok(Some(format!("Path: {path}\n\n{rendered}")))
}
