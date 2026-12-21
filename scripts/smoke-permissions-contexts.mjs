import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const timeout = 15_000;
const prompt =
  'fixture-tool permission_smoke_custom {"query":"context fixture"}';
const fixture = fileURLToPath(
  new URL("permissions-tui-fixture.ts", import.meta.url),
);

function runRpc(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn("pi", args, {
      ...options,
      signal: AbortSignal.timeout(timeout),
      killSignal: "SIGKILL",
    });
    const lines = createInterface({ input: child.stdout });
    const confirmations = [];
    let stderr = "";
    let output = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`Pi RPC exited ${code}: ${stderr}`));
      else resolve({ confirmations, output });
    });
    lines.on("line", (line) => {
      output += `${line}\n`;
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        child.kill();
        reject(error);
        return;
      }
      if (event.type === "extension_ui_request" && event.method === "confirm") {
        confirmations.push(event.title);
        child.stdin.write(
          `${JSON.stringify({
            type: "extension_ui_response",
            id: event.id,
            confirmed: false,
          })}\n`,
        );
      }
      if (event.type === "agent_end") child.stdin.end();
    });
    child.stdin.write(
      `${JSON.stringify({ type: "prompt", id: "permission-context", message: prompt })}\n`,
    );
  });
}

async function checkMode(mode) {
  const scratch = await mkdtemp(join(tmpdir(), "pi-permission-context-"));
  try {
    const cwd = join(scratch, "project");
    const agent = join(scratch, "agent");
    const probe = join(scratch, "context.json");
    await Promise.all([mkdir(cwd), mkdir(agent)]);
    const env = {
      ...process.env,
      HOME: scratch,
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: "1",
      PI_YOLO_MODE: "0",
      PI_PERMISSION_YOLO: "0",
      PI_TOOL_PERMISSIONS_NATIVE_DISABLE: "0",
      PI_SMOKE_USE_CONFIGURED_EXTENSIONS: "0",
      PI_PERMISSION_CONTEXT_PROBE: probe,
      NODE_OPTIONS:
        `${process.env.NODE_OPTIONS ?? ""} --experimental-import-meta-resolve`.trim(),
    };
    const args = [
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--model",
      "permissions-smoke/fixture",
      "-e",
      fixture,
    ];
    if (mode === "rpc") {
      const { confirmations, output } = await runRpc(
        [...args, "--mode", "rpc"],
        { cwd, env },
      );
      assert.deepEqual(confirmations, ["Allow permission_smoke_custom?"]);
      assert.match(output, /User denied permission_smoke_custom[.]/);
      assert.doesNotMatch(output, /CUSTOM_SMOKE_EXECUTED/);
    } else {
      const completed = run(
        "pi",
        [...args, "--mode", mode === "print" ? "text" : mode, "-p", prompt],
        { cwd, env, timeout },
      );
      // Print modes read piped stdin before sending the argument prompt.
      completed.child.stdin.end();
      const { stdout } = await completed;
      assert.match(stdout, /Fixture turn finished/);
      assert.doesNotMatch(stdout, /CUSTOM_SMOKE_EXECUTED/);
      if (mode === "json")
        assert.match(stdout, /Blocked permission_smoke_custom:/);
    }
    const auditLog = await readFile(
      join(scratch, ".pi", "tool-permissions", "audit.log"),
      "utf8",
    );
    const customDecisions = auditLog
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.tool === "permission_smoke_custom")
      .map((entry) => entry.decision);
    assert.deepEqual(customDecisions, [mode === "rpc" ? "deny" : "deny_no_ui"]);
    const context = JSON.parse(await readFile(probe, "utf8"));
    assert.equal(context.mode, mode);
    assert.equal(context.hasUI, mode === "rpc");
    assert.equal(context.hasManagerSessionId, true);
    if (mode === "rpc") assert.equal(context.hasConfirm, true);
    console.log(JSON.stringify(context));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

for (const mode of ["print", "json", "rpc"]) await checkMode(mode);
