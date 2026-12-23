import "../test-support/forbid-fetch.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { stringify as stringifyToml } from "smol-toml";
import toolPermissionPolicy, {
  logSubagentDebug,
  requiresSubagentRuntimeApproval,
  resolveToolPermissionDecision,
} from "./index.ts";
import { setNativePackagePathForTests } from "./native-package.ts";
import { withCapturedProcessExit } from "./native-host-test-support.ts";

test("native registration owns lifecycle, command, and tool callback wiring without duplicates", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "pi-permissions-native-registration-default-"),
  );
  const packagePath = join(directory, "native.cjs");
  writeFileSync(
    packagePath,
    `
exports.probe = (request) => ({ version: 1, operation: request.operation, ok: true, nonce: request.nonce });
exports.registerToolPermissionsCallbacks = (request, pi, bridge) => {
  pi.on("session_start", (event, ctx) => {
    if (ctx.hasUI) ctx.ui.notify("Rust native registration active.", "info");
  });
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "subagent" || event.toolName === "subagent-tool-request") {
      return bridge.authorizeSubagentCall(event, ctx);
    }
    return bridge.authorizeToolCall(event, ctx);
  });
  pi.on("tool_result", () => undefined);
  pi.on("session_shutdown", () => undefined);
  pi.registerCommand("permissions", { description: "Edit user or local tool permissions", handler: () => {} });
  pi.registerEntryRenderer("permission-preview", () => undefined);
  return { version: 1, operation: "register_callbacks", ok: true, nonce: request.nonce, registrations: ["session_start", "tool_call", "tool_result", "session_shutdown", "command:permissions", "entry_renderer:permission-preview"] };
};
`,
    "utf8",
  );
  const previousPackage = process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  const previousDisable = process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const notices: Array<{ message: string; level: string }> = [];
  const commandCalls: Array<{
    name: string;
    options: {
      description?: string;
      handler: (args: string, ctx: unknown) => unknown;
    };
  }> = [];
  const rendererCalls: Array<{
    type: string;
    renderer: (entry: unknown, options: unknown, theme: unknown) => unknown;
  }> = [];
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: unknown) => unknown>
  >();
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const restoreNativePackagePath = setNativePackagePathForTests(packagePath);
  try {
    toolPermissionPolicy({
      registerCommand(
        name: string,
        options: {
          description?: string;
          handler: (args: string, ctx: unknown) => unknown;
        },
      ) {
        commandCalls.push({ name, options });
      },
      registerEntryRenderer(
        type: string,
        renderer: (entry: unknown, options: unknown, theme: unknown) => unknown,
      ) {
        rendererCalls.push({ type, renderer });
      },
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
    } as never);
    assert.equal(handlers.get("session_start")?.length, 1);
    assert.equal(handlers.get("tool_call")?.length, 1);
    assert.equal(handlers.get("tool_result")?.length, 1);
    assert.equal(handlers.get("session_shutdown")?.length, 1);
    assert.equal(commandCalls.length, 1);
    assert.equal(commandCalls[0]?.name, "permissions");
    assert.equal(rendererCalls.length, 1);
    assert.equal(rendererCalls[0]?.type, "permission-preview");
    for (const handler of handlers.get("session_start") ?? []) {
      await handler(
        {},
        {
          hasUI: true,
          cwd: "/tmp",
          ui: {
            notify(message: string, level: string) {
              notices.push({ message, level });
            },
          },
        },
      );
    }
    assert.deepEqual(notices, [
      { message: "Rust native registration active.", level: "info" },
    ]);
    const result = await handlers.get("tool_call")?.[0]?.(
      {
        toolName: "subagent-tool-request",
        toolCallId: "native-tool-call",
        input: {},
      },
      { mode: "child", cwd: "/tmp", hasUI: false, ui: {} },
    );
    assert.equal(result, undefined);
    const toolResult = await handlers.get("tool_result")?.[0]?.(
      { toolCallId: "native-tool-call", content: [] },
      { cwd: "/tmp" },
    );
    assert.equal(toolResult, undefined);
    const shutdownResult = await handlers.get("session_shutdown")?.[0]?.(
      {},
      { sessionId: "native-session" },
    );
    assert.equal(shutdownResult, undefined);
  } finally {
    restoreNativePackagePath();
    if (previousPackage === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = previousPackage;
    if (previousDisable === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = previousDisable;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("production registration provides native steering ownership to main calls only", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "pi-permissions-native-steering-production-"),
  );
  const packagePath = join(directory, "native.cjs");
  writeFileSync(
    packagePath,
    `
exports.probe = (request) => ({ version: 1, operation: request.operation, ok: true, nonce: request.nonce });
exports.registerToolPermissionsCallbacks = (request, pi, bridge) => {
  if (typeof bridge.recordSteering !== "function" || typeof bridge.discardSteering !== "function") {
    throw new Error("native steering capabilities are unavailable");
  }
  pi.on("tool_call", (event, ctx) => {
    if (ctx.mode === "child") return undefined;
    if (event.toolName === "subagent" || event.toolName === "subagent-tool-request") {
      return bridge.authorizeSubagentCall(event, ctx);
    }
    return bridge.authorizeToolCall(event, ctx);
  });
  pi.on("tool_result", () => undefined);
  return { version: 1, operation: "register_callbacks", ok: true, nonce: request.nonce, registrations: ["tool_call", "tool_result"] };
};
`,
    "utf8",
  );
  const previousPackage = process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  const previousDisable = process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const restoreNativePackagePath = setNativePackagePathForTests(packagePath);
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: unknown) => unknown>
  >();
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  try {
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
    } as never);
    assert.equal(handlers.get("tool_call")?.length, 1);
    assert.equal(handlers.get("tool_result")?.length, 1);
    assert.equal(
      await handlers.get("tool_call")?.[0]?.(
        {
          toolName: "subagent-tool-request",
          toolCallId: "child-call",
          input: {},
        },
        { mode: "child", cwd: "/tmp", hasUI: false, ui: {} },
      ),
      undefined,
      "child bridge calls remain isolated from main-session steering",
    );
  } finally {
    restoreNativePackagePath();
    if (previousPackage === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = previousPackage;
    if (previousDisable === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = previousDisable;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup uses WASM registration and does not install a TypeScript engine", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "pi-permissions-native-runtime-"),
  );
  const packagePath = join(directory, "native.cjs");
  writeFileSync(
    packagePath,
    `
exports.probe = (request) => ({ version: 1, operation: request.operation, ok: true, nonce: request.nonce });
exports.registerToolPermissionsCallbacks = (request, pi, bridge) => {
  pi.on("session_start", (event, ctx) => {
    if (ctx.hasUI) ctx.ui.notify("WASM tool-permissions active.", "info");
  });
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "subagent" || event.toolName === "subagent-tool-request") {
      return bridge.authorizeSubagentCall(event, ctx);
    }
    return bridge.authorizeToolCall(event, ctx);
  });
  return {
    version: 1,
    operation: "register_callbacks",
    ok: true,
    nonce: request.nonce,
    registrations: ["session_start", "tool_call"],
  };
};
`,
    "utf8",
  );
  const previousPackage = process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  const previousDisable = process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const notices: string[] = [];
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: unknown) => unknown>
  >();
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const restoreNativePackagePath = setNativePackagePathForTests(packagePath);
  try {
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
    } as never);
    assert.equal(handlers.get("session_start")?.length, 1);
    assert.equal(handlers.get("tool_call")?.length, 1);
    await handlers.get("session_start")?.[0]?.(
      {},
      {
        hasUI: true,
        cwd: "/tmp",
        ui: {
          notify(message: string) {
            notices.push(message);
          },
        },
      },
    );
    assert.deepEqual(notices, ["WASM tool-permissions active."]);
    assert.equal(
      notices.some((message) => /TypeScript fallback/i.test(message)),
      false,
    );
  } finally {
    restoreNativePackagePath();
    if (previousPackage === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = previousPackage;
    if (previousDisable === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = previousDisable;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing WASM fails at load instead of using a TypeScript fallback", () => {
  const previousPackage = process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  const previousDisable = process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const handlers: string[] = [];
  const restoreNativePackagePath = setNativePackagePathForTests(
    "/definitely/missing/tool-permissions-native.cjs",
  );
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const previousError = console.error;
  console.error = () => {};
  try {
    const { exitCode } = withCapturedProcessExit(() =>
      toolPermissionPolicy({
        registerCommand() {},
        registerEntryRenderer() {},
        on(event: string) {
          handlers.push(event);
        },
      } as never),
    );
    assert.equal(exitCode, 1);
    assert.equal(handlers.includes("tool_call"), false);
  } finally {
    console.error = previousError;
    restoreNativePackagePath();
    if (previousPackage === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = previousPackage;
    if (previousDisable === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = previousDisable;
  }
});

test("explicit native disable fails at load instead of probing TypeScript", () => {
  const previousPackage = process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  const previousDisable = process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const handlers: string[] = [];
  process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = "1";
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  const previousError = console.error;
  console.error = () => {};
  try {
    const { exitCode } = withCapturedProcessExit(() =>
      toolPermissionPolicy({
        registerCommand() {},
        registerEntryRenderer() {},
        on(event: string) {
          handlers.push(event);
        },
      } as never),
    );
    assert.equal(exitCode, 1);
    assert.equal(handlers.includes("tool_call"), false);
  } finally {
    console.error = previousError;
    if (previousPackage === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = previousPackage;
    if (previousDisable === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = previousDisable;
  }
});

const userPolicy = stringifyToml({
  permissions: {
    read: { allow: [{}], deny: [] },
    write: { allow: [{}], deny: [] },
    bash: { allow: [{}], deny: [] },
    subagent: { allow: [{}], deny: [] },
    mcp__example__search: { allow: [{}], deny: [] },
  },
});

test("debug logging uses a random private directory and rejects non-regular targets", () => {
  const debugParent = tmpdir();
  const predictableDirectory = join(
    debugParent,
    `pi-subagent-debug-${process.pid}`,
  );
  const previousDebug = process.env.PI_SUBAGENT_DEBUG;
  let debugDirectory: string | undefined;
  rmSync(predictableDirectory, { recursive: true, force: true });
  const existingDirectories = new Set(readdirSync(debugParent));
  process.env.PI_SUBAGENT_DEBUG = "1";

  try {
    logSubagentDebug("permission-prompt-enter", {
      request: {
        actor: { kind: "child", childId: "worker-safe" },
        toolName: "bash",
        cwd: "/workspace",
        input: {
          // Split so gitleaks does not treat the fixture as a live curl auth header.
          command: [
            "curl",
            "-H",
            `'${["Authorization", "secret-token"].join(": ")}'`,
            "https://example.invalid",
          ].join(" "),
        },
      },
      result: { status: "allowed", value: "secret-result" },
    });
    logSubagentDebug("child-tool-request-start", {
      childId: "worker-safe",
      toolName: "unknown-secret-bearing-tool-name",
    });

    const createdDirectories = readdirSync(debugParent).filter(
      (name) =>
        name.startsWith("pi-subagent-debug-") && !existingDirectories.has(name),
    );
    assert.equal(createdDirectories.length, 1);
    debugDirectory = join(debugParent, createdDirectories[0]!);
    assert.notEqual(createdDirectories[0], `pi-subagent-debug-${process.pid}`);
    const debugPath = join(debugDirectory, "events.jsonl");
    const logged = readFileSync(debugPath, "utf8");
    assert.match(logged, /worker-safe/);
    if (process.platform !== "win32")
      assert.equal(statSync(debugDirectory).mode & 0o077, 0);
    assert.match(logged, /inputHash/);
    assert.match(logged, /toolNameHash/);
    assert.doesNotMatch(
      logged,
      /secret-token|secret-result|Authorization|curl|unknown-secret-bearing-tool-name/,
    );
    if (process.platform !== "win32")
      assert.equal(statSync(debugPath).mode & 0o077, 0);

    rmSync(debugPath);
    mkdirSync(debugPath);
    logSubagentDebug("permission-prompt-enter", { childId: "worker-safe" });
    assert.equal(statSync(debugPath).isDirectory(), true);

    rmSync(debugPath, { recursive: true });
    logSubagentDebug("permission-prompt-enter", { childId: "worker-safe" });
    assert.match(readFileSync(debugPath, "utf8"), /worker-safe/);
  } finally {
    rmSync(debugDirectory ?? predictableDirectory, {
      recursive: true,
      force: true,
    });
    if (previousDebug === undefined) delete process.env.PI_SUBAGENT_DEBUG;
    else process.env.PI_SUBAGENT_DEBUG = previousDebug;
  }
});

test("announces the debug log location only to interactive sessions", async () => {
  const previousDebug = process.env.PI_SUBAGENT_DEBUG;
  const previousNativeDisable = process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const notices: Array<{ message: string; level: string }> = [];
  process.env.PI_SUBAGENT_DEBUG = "1";
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;

  try {
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, handler);
      },
    } as never);
    const onSessionStart = handlers.get("session_start");
    assert.ok(onSessionStart);

    await onSessionStart({}, { hasUI: false, ui: { notify() {} } });
    assert.equal(
      notices.some((notice) => /^Subagent debug log:/.test(notice.message)),
      false,
    );

    await onSessionStart(
      {},
      {
        hasUI: true,
        ui: {
          confirm() {
            return Promise.resolve(false);
          },
          custom() {
            return Promise.resolve(undefined);
          },
          getEditorComponent() {
            return undefined;
          },
          notify: (message: string, level: string) =>
            notices.push({ message, level }),
        },
      },
    );
    const debugNotices = notices.filter((notice) =>
      /^Subagent debug log: .+events\.jsonl$/.test(notice.message),
    );
    assert.equal(debugNotices.length, 1);
    assert.equal(debugNotices[0]?.level, "info");
    const debugPath = debugNotices[0]?.message.slice(
      "Subagent debug log: ".length,
    );
    assert.ok(debugPath);
    assert.equal(existsSync(dirname(debugPath)), true);
    try {
      if (process.platform !== "win32") {
        assert.equal(statSync(dirname(debugPath)).mode & 0o077, 0);
      }
      logSubagentDebug("announced-destination-test", {
        childId: "debug-fixture",
      });
      assert.match(
        readFileSync(debugPath, "utf8"),
        /announced-destination-test/,
      );
    } finally {
      rmSync(dirname(debugPath), { recursive: true, force: true });
    }
  } finally {
    if (previousDebug === undefined) delete process.env.PI_SUBAGENT_DEBUG;
    else process.env.PI_SUBAGENT_DEBUG = previousDebug;
    if (previousNativeDisable === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = previousNativeDisable;
  }
});

test("configured custom tools allow non-interactive calls", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-permissions-agent-"));
  writeFileSync(
    join(agentDir, "permissions.toml"),
    stringifyToml({
      permissions: { subagent_result: { allow: [{}], deny: [] } },
    }),
  );
  const handlers = new Map<
    string,
    (
      event: { toolName: string; input: unknown },
      ctx: { cwd: string; hasUI: boolean },
    ) => Promise<unknown>
  >();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const { default: toolPermissionPolicy } = await import(
      `./index.ts?agent-dir=${encodeURIComponent(agentDir)}`
    );
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: { toolName: string; input: unknown },
          ctx: { cwd: string; hasUI: boolean },
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") handlers.set(event, handler);
      },
      getAllTools: () => [{ name: "subagent_result" }],
    } as never);
    assert.equal(
      await handlers.get("tool_call")?.(
        { toolName: "subagent_result", input: { id: "child-1" } },
        {
          cwd: "/tmp/project",
          hasUI: false,
        },
      ),
      undefined,
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("requires a runtime-selection prompt for explicit and inherited subagent accounts", () => {
  assert.equal(
    requiresSubagentRuntimeApproval(
      { task: "inspect", account: "personal" },
      {},
    ),
    true,
  );
  assert.equal(
    requiresSubagentRuntimeApproval(
      { task: "inspect", model: "openai-codex/gpt-5.6" },
      {},
    ),
    true,
  );
  assert.equal(
    requiresSubagentRuntimeApproval(
      { task: "inspect" },
      { PI_ACCOUNT_SWITCHER_NEXT_ID: "work" },
    ),
    true,
  );
  assert.equal(
    requiresSubagentRuntimeApproval(
      { task: "inspect" },
      { PI_ACCOUNT_SWITCHER_ACTIVE_ID: "personal" },
    ),
    true,
  );
  assert.equal(requiresSubagentRuntimeApproval({ task: "inspect" }, {}), false);
});

test("configured subagent deny wins before child runtime resolution or a permission prompt", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-permissions-runtime-deny-"));
  writeFileSync(
    join(agentDir, "permissions.toml"),
    stringifyToml({
      permissions: { subagent: { allow: [{}], deny: [{}] } },
    }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const key = Symbol.for("pi-account-switcher.child-runtime.v1");
  const originalApi = (globalThis as Record<symbol, unknown>)[key];
  let resolveCalls = 0;
  let promptCalls = 0;
  const handlers = new Map<
    string,
    (
      event: {
        toolName: string;
        input: Record<string, unknown>;
        toolCallId: string;
      },
      ctx: unknown,
    ) => Promise<unknown>
  >();
  (globalThis as Record<symbol, unknown>)[key] = {
    resolve: async () => {
      resolveCalls += 1;
      return undefined;
    },
  };
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const { default: toolPermissionPolicy } = await import(
      `./index.ts?runtime-deny=${encodeURIComponent(agentDir)}`
    );
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: {
            toolName: string;
            input: Record<string, unknown>;
            toolCallId: string;
          },
          ctx: unknown,
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") handlers.set(event, handler);
      },
      getAllTools: () => [{ name: "subagent" }],
    } as never);

    const result = await handlers.get("tool_call")?.(
      {
        toolName: "subagent",
        toolCallId: "launch-denied",
        input: { task: "inspect", account: "personal" },
      },
      {
        cwd: "/tmp/project",
        hasUI: true,
        mode: "tui",
        sessionId: "runtime-parent",
        ui: {
          confirm: async () => {
            promptCalls += 1;
            return true;
          },
          custom: async () => {
            promptCalls += 1;
            return undefined;
          },
        },
      },
    );

    assert.deepEqual(result, {
      block: true,
      reason: "Blocked subagent: arguments match a configured deny rule.",
    });
    assert.equal(resolveCalls, 0);
    assert.equal(promptCalls, 0);
  } finally {
    if (originalApi === undefined)
      delete (globalThis as Record<symbol, unknown>)[key];
    else (globalThis as Record<symbol, unknown>)[key] = originalApi;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("resolved child runtime fails closed without a UI despite a broad subagent allow rule", async () => {
  const agentDir = mkdtempSync(
    join(tmpdir(), "pi-permissions-runtime-headless-"),
  );
  writeFileSync(
    join(agentDir, "permissions.toml"),
    stringifyToml({
      permissions: { subagent: { allow: [{}], deny: [] } },
    }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const key = Symbol.for("pi-account-switcher.child-runtime.v1");
  const originalApi = (globalThis as Record<symbol, unknown>)[key];
  let resolveCalls = 0;
  const handlers = new Map<
    string,
    (
      event: {
        toolName: string;
        input: Record<string, unknown>;
        toolCallId: string;
      },
      ctx: unknown,
    ) => Promise<unknown>
  >();
  (globalThis as Record<symbol, unknown>)[key] = {
    resolve: async () => {
      resolveCalls += 1;
      return {
        descriptor: Object.freeze({
          accountId: "personal",
          provider: "openai-codex",
          modelId: "gpt-5.6-terra",
          source: "explicit",
        }),
        async installOauth() {},
        consume: async () => {},
      };
    },
  };
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const { default: toolPermissionPolicy } = await import(
      `./index.ts?runtime-headless=${encodeURIComponent(agentDir)}`
    );
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: {
            toolName: string;
            input: Record<string, unknown>;
            toolCallId: string;
          },
          ctx: unknown,
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") handlers.set(event, handler);
      },
      getAllTools: () => [{ name: "subagent" }],
    } as never);

    const result = await handlers.get("tool_call")?.(
      {
        toolName: "subagent",
        toolCallId: "launch-headless",
        input: { task: "inspect", account: "personal" },
      },
      {
        cwd: "/tmp/project",
        hasUI: false,
        mode: "json",
        model: { provider: "openai-codex", id: "gpt-5.5" },
        ui: {
          confirm: async () => {
            throw new Error("headless launches must not prompt");
          },
        },
      },
    );

    assert.deepEqual(result, {
      block: true,
      reason:
        "Blocked subagent: selected account or model requires interactive approval.",
    });
    assert.equal(resolveCalls, 1);
  } finally {
    if (originalApi === undefined)
      delete (globalThis as Record<symbol, unknown>)[key];
    else (globalThis as Record<symbol, unknown>)[key] = originalApi;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("resolves and displays the selected runtime before approving a broadly allowed launch", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-permissions-runtime-"));
  writeFileSync(
    join(agentDir, "permissions.toml"),
    stringifyToml({
      permissions: { subagent: { allow: [{}], deny: [] } },
    }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const key = Symbol.for("pi-account-switcher.child-runtime.v1");
  const originalApi = (globalThis as Record<symbol, unknown>)[key];
  const resolveCalls: unknown[] = [];
  const components: Array<{
    handleInput(data: string): void;
    render(width: number): string[];
  }> = [];
  let notifyPromptOpened!: () => void;
  const promptOpened = new Promise<void>((resolve) => {
    notifyPromptOpened = resolve;
  });
  const handlers = new Map<
    string,
    (
      event: {
        toolName: string;
        input: Record<string, unknown>;
        toolCallId: string;
      },
      ctx: unknown,
    ) => Promise<unknown>
  >();
  (globalThis as Record<symbol, unknown>)[key] = {
    resolve: async (input: unknown) => {
      resolveCalls.push(input);
      return {
        descriptor: Object.freeze({
          accountId: "personal",
          provider: "openai-codex",
          modelId: "gpt-5.6-terra",
          source: "explicit",
        }),
        async installOauth() {},
        consume: async () => {},
      };
    },
  };
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const { default: toolPermissionPolicy } = await import(
      `./index.ts?runtime-prompt=${encodeURIComponent(agentDir)}`
    );
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: {
            toolName: string;
            input: Record<string, unknown>;
            toolCallId: string;
          },
          ctx: unknown,
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") handlers.set(event, handler);
      },
      getAllTools: () => [{ name: "subagent" }],
    } as never);

    const pending = handlers.get("tool_call")?.(
      {
        toolName: "subagent",
        toolCallId: "launch-1",
        input: { task: "inspect", account: "personal" },
      },
      {
        cwd: "/tmp/project",
        hasUI: true,
        mode: "tui",
        sessionId: "runtime-parent",
        model: { provider: "openai-codex", id: "gpt-5.5" },
        ui: {
          confirm: async () => false,
          custom<T>(
            factory: (
              tui: {
                requestRender(force?: boolean): void;
                stop(): void;
                start(): void;
              },
              theme: unknown,
              keybindings: unknown,
              done: (value: T) => void,
            ) => unknown,
          ): Promise<T> {
            return new Promise<T>((resolve) => {
              components.push(
                factory(
                  { requestRender() {}, stop() {}, start() {} },
                  {
                    fg: (_color: string, text: string) => text,
                    bold: (text: string) => text,
                  },
                  {},
                  resolve,
                ) as {
                  handleInput(data: string): void;
                  render(width: number): string[];
                },
              );
              notifyPromptOpened();
            });
          },
        },
      },
    );

    await promptOpened;
    assert.equal(resolveCalls.length, 1);
    const text = components[0].render(120).join("\n");
    assert.match(text, /Account: personal/);
    assert.match(text, /Source: explicit/);
    assert.match(text, /Runtime: openai-codex\/gpt-5\.6-terra/);
    assert.match(text, /later child tool actions require separate approval/i);
    components[0].handleInput("\x04");
    assert.deepEqual(await pending, {
      block: true,
      reason: "User denied subagent delegation.",
    });
  } finally {
    if (originalApi === undefined)
      delete (globalThis as Record<symbol, unknown>)[key];
    else (globalThis as Record<symbol, unknown>)[key] = originalApi;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("subagent_result with full_context evaluates under write permission policy", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-permissions-export-deny-"));
  const exportDir = mkdtempSync(join(tmpdir(), "pi-export-dest-"));
  const exportPath = join(exportDir, "output.json");
  writeFileSync(
    join(agentDir, "permissions.toml"),
    stringifyToml({
      permissions: { write: { allow: [], deny: [{ path: exportDir }] } },
    }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const handlers = new Map<
    string,
    (
      event: {
        toolName: string;
        input: Record<string, unknown>;
        toolCallId: string;
      },
      ctx: unknown,
    ) => Promise<unknown>
  >();
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const { default: toolPermissionPolicy } = await import(
      `./index.ts?export-deny=${encodeURIComponent(agentDir)}`
    );
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: {
            toolName: string;
            input: Record<string, unknown>;
            toolCallId: string;
          },
          ctx: unknown,
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") handlers.set(event, handler);
      },
      getAllTools: () => [{ name: "subagent_result" }],
    } as never);

    const input = {
      id: "child-1234",
      full_context: exportPath,
      overwrite: true,
    };
    const result = await handlers.get("tool_call")?.(
      {
        toolName: "subagent_result",
        toolCallId: "export-call-1",
        input,
      },
      {
        cwd: exportDir,
        hasUI: false,
        mode: "json",
      },
    );

    assert.deepEqual(result, {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    });
    assert.equal(
      input.full_context,
      join(realpathSync(exportDir), "output.json"),
    );
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("all protected tool families use the scoped decision boundary", () => {
  const userPath = join(
    mkdtempSync(join(tmpdir(), "pi-permissions-index-")),
    "permissions.toml",
  );
  writeFileSync(userPath, userPolicy);
  const cases: Array<[string, unknown]> = [
    ["read", { path: "/tmp/file" }],
    ["ls", { path: "/tmp" }],
    ["grep", { path: "/tmp/file", pattern: "x" }],
    ["find", { path: "/tmp" }],
    ["write", { path: "/tmp/file", content: "x" }],
    ["edit", { path: "/tmp/file", edits: [] }],
    ["bash", { command: "pwd" }],
    ["subagent", { agent: "worker", task: "inspect" }],
    ["mcp__example__search", { query: "public" }],
  ];

  for (const [toolName, input] of cases) {
    assert.equal(
      resolveToolPermissionDecision(toolName, input, "/tmp/project", {
        userPermissionsPath: userPath,
        trustResolver: () => null,
      }).decision,
      "allow",
      toolName,
    );
  }
});

test("find_tools and find_skills policy evaluation matches generic custom-tool behavior", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-permissions-finders-"));
  writeFileSync(
    join(agentDir, "permissions.toml"),
    stringifyToml({
      permissions: {
        find_tools: { allow: [{}], deny: [] },
        find_skills: { allow: [], deny: [{}] },
      },
    }),
  );
  const emptyAgentDir = mkdtempSync(
    join(tmpdir(), "pi-permissions-finders-empty-"),
  );
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(emptyAgentDir, { recursive: true, force: true });
  });
  writeFileSync(
    join(emptyAgentDir, "permissions.toml"),
    stringifyToml({
      permissions: {},
    }),
  );

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const handlers = new Map<
    string,
    (
      event: { toolName: string; input: Record<string, unknown> },
      ctx: unknown,
    ) => Promise<unknown>
  >();
  try {
    const { default: toolPermissionPolicy } = await import(
      `./index.ts?finders=${encodeURIComponent(agentDir)}`
    );
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: { toolName: string; input: Record<string, unknown> },
          ctx: unknown,
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") handlers.set(event, handler);
      },
      getAllTools: () => [{ name: "find_tools" }, { name: "find_skills" }],
    } as never);

    const toolCall = handlers.get("tool_call")!;

    // 1. Configured allow rule for find_tools allows execution without prompt in headless mode
    const allowResult = await toolCall(
      { toolName: "find_tools", input: { query: "grep" } },
      { cwd: agentDir, hasUI: false, mode: "json" },
    );
    assert.equal(allowResult, undefined);

    // 2. Configured deny rule for find_skills blocks execution
    const denyResult = await toolCall(
      { toolName: "find_skills", input: { query: "tdd" } },
      { cwd: agentDir, hasUI: false, mode: "json" },
    );
    assert.deepEqual(denyResult, {
      block: true,
      reason: "Blocked find_skills: arguments match a configured deny rule.",
    });

    // 3. Unmatched finder without UI in empty permissions config blocks execution
    process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
    const emptyHandlers = new Map<
      string,
      (
        event: { toolName: string; input: Record<string, unknown> },
        ctx: unknown,
      ) => Promise<unknown>
    >();
    const { default: emptyPermissionPolicy } = await import(
      `./index.ts?finders-empty=${encodeURIComponent(emptyAgentDir)}`
    );
    emptyPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: { toolName: string; input: Record<string, unknown> },
          ctx: unknown,
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") emptyHandlers.set(event, handler);
      },
      getAllTools: () => [{ name: "find_tools" }, { name: "find_skills" }],
    } as never);

    const unmatchedResult = await emptyHandlers.get("tool_call")!(
      { toolName: "find_tools", input: { query: "unmatched" } },
      { cwd: emptyAgentDir, hasUI: false, mode: "json" },
    );
    assert.deepEqual(unmatchedResult, {
      block: true,
      reason:
        "Blocked find_tools: tool use requires explicit interactive permission or an allow rule.",
    });
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("registered Pi MCP tools use regress code-unit matching in the production entrypoint", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-permissions-mcp-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const policy = stringifyToml({
    permissions: {
      mcp__notion__notion_search: { allow: [{}], deny: [{ query: "^..$" }] },
    },
  });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<
    string,
    (
      event: { toolName: string; input: Record<string, unknown> },
      ctx: unknown,
    ) => Promise<unknown>
  >();

  try {
    const { default: permissionPolicy } = await import(
      `./index.ts?normal-mcp=${encodeURIComponent(agentDir)}`
    );
    permissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: { toolName: string; input: Record<string, unknown> },
          ctx: unknown,
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") handlers.set(event, handler);
      },
      getAllTools: () => [{ name: "mcp__notion__notion_search" }],
    } as never);

    for (const metadata of [
      "",
      "metadata = 1e9999\n",
      "metadata = 1900-02-29\n",
    ]) {
      writeFileSync(join(agentDir, "permissions.toml"), metadata + policy);
      const result = await handlers.get("tool_call")!(
        {
          toolName: "mcp__notion__notion_search",
          input: { query: "😀" },
        },
        { cwd: agentDir, hasUI: false, mode: "json" },
      );
      assert.deepEqual(
        result,
        {
          block: true,
          reason:
            "Blocked mcp__notion__notion_search: arguments match a configured deny rule.",
        },
        metadata || "standard TOML",
      );
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("production Bash policy applies regress to a denied subcommand before a catch-all allow", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-bash-regress-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(
    join(agentDir, "permissions.toml"),
    `
[permissions.bash]
deny = [{ command = '^printf ..$' }]
allow = [{}]
`,
  );
  const handlers = new Map<
    string,
    (event: unknown, context: unknown) => unknown
  >();
  try {
    const { default: policy } = await import(
      `./index.ts?bash-regress=${encodeURIComponent(agentDir)}`
    );
    policy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(name: string, handler: (event: unknown, context: unknown) => unknown) {
        handlers.set(name, handler);
      },
    } as never);
    const call = handlers.get("tool_call");
    assert.ok(call);
    const context = { cwd: agentDir, hasUI: false, mode: "json" };
    assert.deepEqual(
      await call(
        {
          toolName: "bash",
          toolCallId: "bash-batch",
          input: { command: "printf first | printf 😀" },
        },
        context,
      ),
      {
        block: true,
        reason:
          'Blocked bash command: subcommand "printf 😀" matches a configured deny rule.',
      },
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("production read-family calls enforce regress on their canonical path", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-read-regress-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(
    join(agentDir, "permissions.toml"),
    `
[permissions.read]
deny = [{ path = '^/.*/..[.]txt$' }]
allow = [{}]
`,
  );
  writeFileSync(join(agentDir, "😀.txt"), "fixture");
  const handlers = new Map<
    string,
    (event: unknown, context: unknown) => unknown
  >();
  try {
    const { default: policy } = await import(
      `./index.ts?read-regress=${encodeURIComponent(agentDir)}`
    );
    policy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(name: string, handler: (event: unknown, context: unknown) => unknown) {
        handlers.set(name, handler);
      },
    } as never);
    const call = handlers.get("tool_call");
    assert.ok(call);
    const context = { cwd: agentDir, hasUI: false, mode: "json" };
    for (const tool of ["read", "grep", "find", "ls"]) {
      const input = { path: "😀.txt" };
      assert.deepEqual(
        await call(
          { toolName: tool, toolCallId: `regress-${tool}`, input },
          context,
        ),
        {
          block: true,
          reason: `Blocked ${tool}: arguments match a configured deny rule.`,
        },
        tool,
      );
      assert.equal(input.path, join(realpathSync(agentDir), "😀.txt"));
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("production mutation policy uses regress after write resolution and edit preflight", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-mutation-regress-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  mkdirSync(project);
  const target = join(project, "😀.txt");
  writeFileSync(target, "before\n");
  writeFileSync(
    join(directory, "permissions.toml"),
    `
[permissions.write]
deny = [{ path = '^/.*/..[.]txt$' }]
allow = [{}]
`,
  );
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  try {
    const handlers = new Map<
      string,
      (event: unknown, context: unknown) => unknown
    >();
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(name: string, handler: (event: unknown, context: unknown) => unknown) {
        handlers.set(name, handler);
      },
    } as never);
    const call = handlers.get("tool_call");
    assert.ok(call);
    const context = { cwd: project, hasUI: false, mode: "json" };
    for (const { tool, input } of [
      { tool: "write", input: { path: "😀.txt", content: "after\n" } },
      {
        tool: "edit",
        input: {
          path: "😀.txt",
          edits: [{ oldText: "before", newText: "after" }],
        },
      },
    ]) {
      assert.deepEqual(
        await call(
          { toolName: tool, toolCallId: `regress-${tool}`, input },
          context,
        ),
        {
          block: true,
          reason: `Blocked ${tool}: arguments match a configured deny rule.`,
        },
      );
      assert.equal(input.path, join(realpathSync(project), "😀.txt"));
      assert.equal(readFileSync(target, "utf8"), "before\n");
    }
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("production context exports enforce regress on the canonical destination but lookups do not", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-export-regress-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  mkdirSync(project);
  writeFileSync(
    join(directory, "permissions.toml"),
    `
[permissions.write]
deny = [{ path = '^/.*/..[.]json$' }]
allow = [{}]
`,
  );
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  try {
    const handlers = new Map<
      string,
      (event: unknown, context: unknown) => unknown
    >();
    toolPermissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(name: string, handler: (event: unknown, context: unknown) => unknown) {
        handlers.set(name, handler);
      },
    } as never);
    const call = handlers.get("tool_call");
    assert.ok(call);
    const context = { cwd: project, hasUI: false, mode: "json" };
    const input = { id: "fixture-child", full_context: "@😀.json" };
    assert.equal(
      await call(
        {
          toolName: "subagent_result",
          toolCallId: "plain-lookup",
          input: { id: input.id },
        },
        context,
      ),
      undefined,
    );
    assert.deepEqual(
      await call(
        { toolName: "subagent_result", toolCallId: "regress-export", input },
        context,
      ),
      {
        block: true,
        reason: "Blocked write: arguments match a configured deny rule.",
      },
    );
    const target = join(realpathSync(project), "😀.json");
    assert.equal(input.full_context, target);
    assert.equal(existsSync(target), false);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("the native permission prompt renders a write diff exceeding 1000 lines in full", async () => {
  initTheme("dark", false);
  const agentDir = mkdtempSync(join(tmpdir(), "pi-permissions-huge-body-"));
  writeFileSync(
    join(agentDir, "permissions.toml"),
    stringifyToml({ permissions: {} }),
  );
  const project = mkdtempSync(join(tmpdir(), "pi-project-huge-body-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const handlers = new Map<
      string,
      (
        event: { toolName: string; input: Record<string, unknown> },
        ctx: unknown,
      ) => Promise<unknown>
    >();
    const { default: permissionPolicy } = await import(
      `./index.ts?huge-body=${encodeURIComponent(agentDir)}`
    );
    permissionPolicy({
      registerCommand() {},
      registerEntryRenderer() {},
      on(
        event: string,
        handler: (
          event: { toolName: string; input: Record<string, unknown> },
          ctx: unknown,
        ) => Promise<unknown>,
      ) {
        if (event === "tool_call") handlers.set(event, handler);
      },
      getAllTools: () => [],
    } as never);

    const hugeContent = Array.from(
      { length: 1005 },
      (_, i) => `line ${i}`,
    ).join("\n");
    let rendered = "";
    const write = {
      toolName: "write",
      toolCallId: "huge-write-preview",
      input: { path: "huge.txt", content: hugeContent },
    };
    const result = await handlers.get("tool_call")!(write, {
      cwd: project,
      hasUI: true,
      mode: "tui",
      sessionId: "huge-body-session",
      ui: {
        custom<T>(
          factory: (
            tui: { requestRender(): void },
            theme: unknown,
            keybindings: unknown,
            done: (value: T) => void,
          ) => {
            render(width: number): string[];
            handleInput(input: string): void;
          },
        ) {
          return new Promise<T>((resolve) => {
            const component = factory(
              { requestRender() {} },
              {
                fg: (_style: string, text: string) => text,
                bold: (text: string) => text,
              },
              {},
              resolve,
            );
            rendered = component.render(120).join("\n");
            queueMicrotask(() => component.handleInput("\x04"));
          });
        },
      },
    });

    assert.deepEqual(result, { block: true, reason: "User denied write." });
    assert.match(rendered, /line 1004/);
    assert.doesNotMatch(rendered, /truncated|more lines/);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});
