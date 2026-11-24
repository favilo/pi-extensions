import "../test-support/forbid-fetch.ts";
import { createRequire } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { NATIVE_CONTRACT_VERSION } from "./native-contract.ts";
import { NATIVE_NODE_HOST } from "./native-host-test-support.ts";
import { createPromptInteraction } from "./native-prompt-queue.ts";
import {
  bundledNativePackagePath,
  requireNativePackage,
  setNativePackagePathForTests,
} from "./native-package.ts";
import { nodeHost } from "./node-host.ts";
import {
  hasNativeRegistration,
  registerNativeToolPermissionsCallbacks,
} from "./native-registration-loader.ts";

function withNativeRegistrationModule(source: string, run: () => void): void {
  const previousPackage = process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  const previousDisable = process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const directory = mkdtempSync(
    join(tmpdir(), "tool-permissions-native-registration-"),
  );
  const packagePath = join(directory, "index.cjs");
  writeFileSync(packagePath, source, "utf8");
  process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = "1";
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const restorePackagePath = setNativePackagePathForTests(packagePath);
  try {
    run();
  } finally {
    restorePackagePath();
    if (previousPackage === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = previousPackage;
    if (previousDisable === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = previousDisable;
    rmSync(directory, { recursive: true, force: true });
  }
}

const compatibleProbe = `exports.probe = (request) => ({ version: ${NATIVE_CONTRACT_VERSION}, operation: request.operation, ok: true, nonce: request.nonce });`;

function registerBundledNative(
  native: {
    registerToolPermissionsCallbacks: (...args: any[]) => unknown;
  },
  request: unknown,
  pi: unknown,
  bridge: unknown,
  nodeHost: unknown = NATIVE_NODE_HOST,
) {
  return native.registerToolPermissionsCallbacks(request, pi, bridge, nodeHost);
}

test("native registration passes pi so native can call pi.on for lifecycle diagnostics", async () => {
  const moduleSource = `${compatibleProbe}
exports.registerToolPermissionsCallbacks = (request, pi) => {
  assert.equal(typeof pi.on, "function");
  pi.on("session_start", (_event, ctx) => {
    if (ctx.hasUI) ctx.ui.notify("Rust native registration active.", "info");
  });
  return { version: ${NATIVE_CONTRACT_VERSION}, operation: "register_callbacks", ok: true, nonce: request.nonce, registrations: ["session_start"] };
};
const assert = require("node:assert/strict");
`;
  const handlers = new Map<string, (event: unknown, ctx: any) => unknown>();
  withNativeRegistrationModule(moduleSource, () => {
    const result = registerNativeToolPermissionsCallbacks({
      on(eventName: string, handler: (event: unknown, ctx: any) => unknown) {
        handlers.set(eventName, handler);
      },
    } as never);
    assert.deepEqual(result, {
      mode: "native",
      registrations: ["session_start"],
    });
  });
  const notices: Array<{ message: string; level: string }> = [];
  await handlers.get("session_start")?.(
    {},
    {
      hasUI: true,
      ui: {
        notify: (message: string, level: string) =>
          notices.push({ message, level }),
      },
    },
  );
  assert.deepEqual(notices, [
    { message: "Rust native registration active.", level: "info" },
  ]);
});

test("native registration passes a narrow NodeHost separately from temporary permission callbacks", () => {
  const moduleSource = `${compatibleProbe}
exports.registerToolPermissionsCallbacks = (request, pi, bridge, nodeHost) => {
  assert.equal(typeof bridge.authorizeToolCall, "function");
  assert.equal("environment" in bridge, false);
  if (!nodeHost) throw new Error("NodeHost capability source is missing");
  assert.deepEqual(Object.keys(nodeHost).sort(), [
    "environment",
    "fileSystem",
    "time",
  ]);
  return { version: ${NATIVE_CONTRACT_VERSION}, operation: "register_callbacks", ok: true, nonce: request.nonce, registrations: ["tool_call"] };
};
const assert = require("node:assert/strict");
`;
  withNativeRegistrationModule(moduleSource, () => {
    const result = registerNativeToolPermissionsCallbacks(
      { on() {} } as never,
      { authorizeToolCall() {} },
      NATIVE_NODE_HOST,
    );
    assert.deepEqual(result, { mode: "native", registrations: ["tool_call"] });
  });
});

test("the WASM editor refuses a local policy that resolves outside Pi's trusted project", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-wasm-permissions-target-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const outside = join(root, "outside");
  mkdirSync(cwd);
  mkdirSync(outside);
  symlinkSync(
    outside,
    join(cwd, ".pi"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const target = join(cwd, ".pi", "permissions.toml");
  let trusted = true;
  const opened: string[] = [];
  const native = requireNativePackage(bundledNativePackagePath()) as Parameters<
    typeof registerBundledNative
  >[0];
  const commands = new Map<
    string,
    (args: string, context: unknown) => Promise<void>
  >();
  registerBundledNative(
    native,
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "permissions-target",
    },
    {
      on() {},
      registerEntryRenderer() {},
      registerCommand(
        name: string,
        command: { handler: (args: string, context: unknown) => Promise<void> },
      ) {
        commands.set(name, command.handler);
      },
    },
    {
      authorizeToolCall() {},
      async launchExternalEditor(_tui: unknown, path: string) {
        opened.push(path);
        return true;
      },
      // Keep the previous ABI functional: it would use a pre-resolved target verbatim.
      resolvePermissionEditorTarget: () => ({ scope: "local", path: target }),
      projectConfig: {
        agentDir: () => root,
        configDirName: ".pi",
        trustEntry: () => (trusted ? { path: cwd, decision: true } : null),
      },
    },
    nodeHost,
  );
  const command = commands.get("permissions");
  assert.ok(command, "Rust must register the permissions command");
  const notices: string[] = [];
  let editorShown = false;
  const context = {
    cwd,
    mode: "tui",
    hasUI: true,
    ui: {
      notify: (message: string) => notices.push(message),
      confirm: async () => false,
      getEditorComponent: () => ({}),
      custom(
        factory: (
          tui: unknown,
          theme: unknown,
          keys: unknown,
          done: () => void,
        ) => unknown,
      ) {
        editorShown = true;
        return new Promise<void>((done) => {
          factory({}, {}, {}, done);
        });
      },
    },
  };
  await command("local", context);

  assert.equal(
    editorShown,
    false,
    "the editor must not open an out-of-trust target",
  );
  assert.equal(existsSync(join(outside, "permissions.toml")), false);
  const untrustedError =
    "Local permissions cannot be edited because this directory is not trusted.";
  assert.deepEqual(notices, [untrustedError]);
  assert.deepEqual(opened, []);

  rmSync(join(cwd, ".pi"));
  trusted = false;
  await command("local", context);
  assert.deepEqual(notices, [untrustedError, untrustedError]);
  assert.equal(existsSync(target), false);

  trusted = true;
  await command("user extra", context);
  assert.equal(notices.at(-1), "Usage: /permissions [user|local]");
  await command("local", context);
  assert.deepEqual(opened, [
    join(realpathSync(cwd), ".pi", "permissions.toml"),
  ]);
  assert.equal(existsSync(target), true);
});

test("bundled Rust registration calls pi.on and registerCommand for delegated callbacks", async (t) => {
  let register:
    | ((
        request: unknown,
        pi: unknown,
        bridge?: unknown,
      ) => { ok: boolean; operation: string; registrations: string[] })
    | undefined;
  try {
    register = (
      createRequire(import.meta.url)("../../native/generated/index.js") as {
        registerToolPermissionsCallbacks?: typeof register;
      }
    ).registerToolPermissionsCallbacks;
  } catch {
    t.skip("native artifact is not built; run npm run build:native");
    return;
  }
  assert.ok(register);
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: any) => unknown>
  >();
  const commands = new Map<
    string,
    { description?: string; handler: (args: string, ctx: unknown) => unknown }
  >();
  const renderers = new Map<
    string,
    (entry: unknown, options: unknown, theme: unknown) => unknown
  >();
  const handledToolCalls: Array<{ event: unknown; ctx: unknown }> = [];
  const handledCommands: Array<{ args: unknown; ctx: unknown }> = [];
  const editorOperations: string[] = [];
  const agentDir = join(tmpdir(), "fixture-agent");
  const policyPath = join(agentDir, "permissions.toml");
  const response = (
    register as (...args: any[]) => {
      ok: boolean;
      operation: string;
      registrations: string[];
    }
  )(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "registration-parity",
    },
    {
      on(eventName: string, handler: (event: unknown, ctx: any) => unknown) {
        handlers.set(eventName, [...(handlers.get(eventName) ?? []), handler]);
      },
      registerCommand(
        name: string,
        options: {
          description?: string;
          handler: (args: string, ctx: unknown) => unknown;
        },
      ) {
        commands.set(name, options);
      },
      registerEntryRenderer(
        type: string,
        renderer: (entry: unknown, options: unknown, theme: unknown) => unknown,
      ) {
        renderers.set(type, renderer);
      },
    },
    {
      authorizeToolCall(event: unknown, ctx: unknown) {
        handledToolCalls.push({ event, ctx });
        return { block: true, reason: "delegated" };
      },
      handlePermissionsCommand(args: unknown, ctx: unknown) {
        handledCommands.push({ args, ctx });
        return Promise.resolve();
      },
      projectConfig: {
        agentDir: () => agentDir,
        configDirName: ".pi",
        trustEntry: () => null,
      },
      async launchExternalEditor(tui: unknown, path: string) {
        assert.equal(tui, editorTui);
        editorOperations.push(`launch:${path}`);
        return true;
      },
      permissionPreviewSummary(id: string, count: number) {
        assert.equal(id, "preview-review");
        return `${count} lines`;
      },
      drawPermissionPreviewText(text: string, width: number) {
        assert.equal(width, 80);
        return text.split("\n");
      },
      textRenderer: {
        renderText(text: string, width: number) {
          assert.equal(width, 80);
          return text.split("\n");
        },
      },
    },
    {
      ...NATIVE_NODE_HOST,
      fileSystem: {
        ...NATIVE_NODE_HOST.fileSystem,
        mkdir(path: string, options: { recursive: boolean }) {
          assert.equal(options.recursive, true);
          editorOperations.push(`mkdir:${path}`);
        },
        appendFile(path: string, text: string) {
          assert.equal(
            text,
            "",
            "preparing the policy must preserve its contents",
          );
          editorOperations.push(`append:${path}`);
        },
      },
    },
  );
  assert.equal(response.ok, true);
  assert.equal(response.operation, "register_callbacks");
  assert.deepEqual(response.registrations, [
    "session_start",
    "tool_call",
    "tool_result",
    "session_shutdown",
    "command:permissions",
    "entry_renderer:permission-preview",
  ]);
  assert.deepEqual(
    [...handlers.keys()],
    ["session_shutdown", "session_start", "tool_call", "tool_result"],
    "Rust installs its session lifetime guard before the tool and lifecycle callbacks",
  );
  assert.equal(
    commands.get("permissions")?.description,
    "Edit user or local tool permissions",
  );
  assert.deepEqual(
    await commands.get("permissions")?.handler("bogus", { cwd: "/tmp" }),
    undefined,
    "Rust rejects invalid /permissions arguments without calling the TypeScript command bridge",
  );
  const renderer = renderers.get("permission-preview");
  assert.ok(renderer);
  assert.equal(renderer({ data: { title: "invalid" } }, {}, {}), undefined);
  const rendererTheme = {
    prefix: "theme",
    fg(color: string, text: string) {
      return `${this.prefix}:${color}:${text}`;
    },
    bold(text: string) {
      return `${this.prefix}:bold:${text}`;
    },
  };
  const preview = renderer(
    { data: { title: "Review", body: "Body", toolCallId: "preview-review" } },
    { expanded: true },
    rendererTheme,
  ) as { render(width: number): string[] };
  assert.deepEqual(
    preview.render(80),
    [],
    "a persisted entry without a live Rust review must not render a legacy summary",
  );

  const notices: Array<{ message: string; level: string }> = [];
  const sessionStartEvent = {};
  const sessionStartContext = {
    hasUI: true,
    sessionManager: { getSessionId: () => "preview-registration-session" },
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
  };
  await handlers.get("session_start")?.[0](
    sessionStartEvent,
    sessionStartContext,
  );
  assert.deepEqual(notices, [
    { message: "Rust native registration active.", level: "info" },
  ]);
  const nativeReview = createPromptInteraction(0);
  nativeReview.togglePreview();
  const reviewId = nativeReview.trackPreviewInSession(
    "preview-registration-session",
    "preview-review",
  );
  assert.equal(typeof reviewId, "number");
  const entry = {
    title: "Review",
    body: "Body",
    toolCallId: "preview-review",
    reviewId,
  };
  const livePreview = renderer({ data: entry }, {}, rendererTheme) as {
    render(width: number): string[];
  };
  assert.deepEqual(livePreview.render(80), [
    "theme:accent:theme:bold:Review",
    "",
    "theme:dim:1 lines — Ctrl+O to expand",
  ]);
  const wrongCall = renderer(
    { data: { ...entry, toolCallId: "wrong-call" } },
    {},
    rendererTheme,
  ) as { render(width: number): string[] };
  assert.deepEqual(wrongCall.render(80), []);

  const toolCallEvent = {
    toolName: "read",
    toolCallId: "native-tool-call",
    input: { path: "README.md" },
  };
  const toolCallContext = { cwd: "/tmp", hasUI: false, ui: {} };
  assert.deepEqual(
    await handlers.get("tool_call")?.[0](toolCallEvent, toolCallContext),
    { block: true, reason: "delegated" },
  );
  assert.deepEqual(handledToolCalls, [
    { event: toolCallEvent, ctx: toolCallContext },
  ]);
  const toolResultEvent = { toolCallId: "native-tool-call", content: [] };
  const toolResultContext = { cwd: "/tmp" };
  assert.equal(
    await handlers.get("tool_result")?.[0](toolResultEvent, toolResultContext),
    undefined,
  );
  const editorTui = {};
  const commandContext = {
    cwd: "/tmp",
    mode: "tui",
    hasUI: true,
    ui: {
      ...sessionStartContext.ui,
      custom(
        factory: (
          tui: unknown,
          theme: unknown,
          keys: unknown,
          done: () => void,
        ) => { render(width: number): string[] },
      ) {
        return new Promise<void>((done) => {
          const component = factory(editorTui, {}, {}, done);
          assert.match(component.render(80).join(""), /permissions\.toml/);
        });
      },
    },
  };
  for (const args of ["", "user"]) {
    await commands.get("permissions")?.handler(args, commandContext);
  }
  assert.deepEqual(
    handledCommands,
    [],
    "valid /permissions handling is Rust-owned and does not call the TypeScript bridge",
  );
  const openUserPolicy = [
    `mkdir:${agentDir}`,
    `append:${policyPath}`,
    `launch:${policyPath}`,
  ];
  assert.deepEqual(editorOperations, [...openUserPolicy, ...openUserPolicy]);
  const shutdownEvent = {};
  const shutdownContext = { sessionId: "native-session" };
  const shutdownHandlers = handlers.get("session_shutdown") ?? [];
  assert.equal(shutdownHandlers.length, 1);
  await shutdownHandlers[0](shutdownEvent, shutdownContext);
  assert.deepEqual(
    livePreview.render(80),
    [],
    "retained renderers cannot draw after shutdown",
  );
  assert.equal(
    nativeReview.trackPreviewInSession("preview-registration-session", "late"),
    null,
  );
});

test("Rust announces startup without a TypeScript lifecycle callback", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerToolPermissionsCallbacks(
      request: unknown,
      pi: unknown,
      bridge: unknown,
    ): { registrations: string[] };
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const response = registerBundledNative(
    native,
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "rust-startup-only",
    },
    {
      on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(name, handler);
      },
      registerCommand() {},
      registerEntryRenderer() {},
    },
    { ...NATIVE_NODE_HOST, authorizeToolCall() {} },
  ) as { registrations: string[] };
  assert.ok(response.registrations.includes("session_start"));
  const notices: Array<{ message: string; level: string }> = [];
  await handlers.get("session_start")?.(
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
        notify(message: string, level: string) {
          notices.push({ message, level });
        },
      },
    },
  );
  assert.deepEqual(notices, [
    { message: "Rust native registration active.", level: "info" },
  ]);
});

test("Rust announces the directory returned by Node's mkdtemp primitive", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  );
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  registerBundledNative(
    native,
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "rust-debug-temp-directory",
    },
    {
      on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(name, handler);
      },
      registerCommand() {},
      registerEntryRenderer() {},
    },
    { authorizeToolCall() {} },
    {
      ...NATIVE_NODE_HOST,
      environment: {
        ...NATIVE_NODE_HOST.environment,
        get: (name: string) => (name === "PI_SUBAGENT_DEBUG" ? "1" : undefined),
      },
      fileSystem: {
        ...NATIVE_NODE_HOST.fileSystem,
        tmpdir: () => "/fixture",
        join,
        mkdtemp(prefix: string) {
          assert.equal(prefix, join("/fixture", "pi-subagent-debug-"));
          return join("/fixture", "pi-subagent-debug-a1b2c3");
        },
      },
    },
  );
  const notices: string[] = [];
  const start = handlers.get("session_start");
  assert.ok(start);
  await start(
    {},
    {
      hasUI: true,
      ui: {
        confirm: async () => false,
        custom: async () => undefined,
        getEditorComponent: () => undefined,
        notify: (message: string) => notices.push(message),
      },
    },
  );
  assert.equal(
    notices.find((notice) => notice.startsWith("Subagent debug log:")),
    `Subagent debug log: ${join("/fixture", "pi-subagent-debug-a1b2c3", "events.jsonl")}`,
  );
});

test("Rust preserves the YOLO startup notification without a TypeScript lifecycle callback", async () => {
  const previousYolo = process.env.PI_YOLO_MODE;
  process.env.PI_YOLO_MODE = "1";
  try {
    const native = createRequire(import.meta.url)(
      "../../native/generated/index.js",
    ) as {
      registerToolPermissionsCallbacks(
        request: unknown,
        pi: unknown,
        bridge: unknown,
      ): unknown;
    };
    const handlers = new Map<
      string,
      (event: unknown, ctx: unknown) => unknown
    >();
    registerBundledNative(
      native,
      {
        version: NATIVE_CONTRACT_VERSION,
        operation: "register_callbacks",
        nonce: "rust-yolo-startup",
      },
      {
        on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
          handlers.set(name, handler);
        },
        registerCommand() {},
        registerEntryRenderer() {},
      },
      {
        ...NATIVE_NODE_HOST,
        authorizeToolCall() {},
      },
    );
    const notices: Array<{ message: string; level: string }> = [];
    await handlers.get("session_start")?.(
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
          notify(message: string, level: string) {
            notices.push({ message, level });
          },
        },
        cwd: "/workspace",
      },
    );
    assert.ok(
      notices.some(
        (notice) =>
          notice.message ===
            "YOLO permission mode active via environment variable." &&
          notice.level === "warning",
      ),
    );
  } finally {
    if (previousYolo === undefined) delete process.env.PI_YOLO_MODE;
    else process.env.PI_YOLO_MODE = previousYolo;
  }
});

test("Rust manages startup audit storage through generic Node primitives", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-startup-audit-"));
  const directory = join(home, ".pi", "tool-permissions");
  const legacy = join(home, ".config", "pi", "audit.log");
  const expired = join(directory, "audit-2026-07-23.log");
  const retained = join(directory, "audit-2026-07-24.log");
  try {
    mkdirSync(directory, { recursive: true });
    mkdirSync(join(home, ".config", "pi"), { recursive: true });
    writeFileSync(legacy, "legacy\n");
    writeFileSync(expired, "expired\n");
    writeFileSync(retained, "retained\n");
    const native = createRequire(import.meta.url)(
      "../../native/generated/index.js",
    ) as {
      registerToolPermissionsCallbacks(
        request: unknown,
        pi: unknown,
        bridge: unknown,
      ): unknown;
    };
    const handlers = new Map<
      string,
      (event: unknown, ctx: unknown) => unknown
    >();
    registerBundledNative(
      native,
      {
        version: NATIVE_CONTRACT_VERSION,
        operation: "register_callbacks",
        nonce: "rust-yolo-startup-audit",
      },
      {
        on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
          handlers.set(name, handler);
        },
        registerCommand() {},
        registerEntryRenderer() {},
      },
      { authorizeToolCall() {} },
      {
        ...NATIVE_NODE_HOST,
        environment: {
          get: (name: string) => (name === "PI_YOLO_MODE" ? "1" : undefined),
          homedir: () => home,
        },
        time: {
          nowIso: () => "2026-07-31T12:00:00.000Z",
          parseIso: Date.parse,
        },
        fileSystem: {
          ...NATIVE_NODE_HOST.fileSystem,
          appendFile: appendFileSync,
          exists: existsSync,
          link: linkSync,
          mkdir: mkdirSync,
          readFile: (path: string) => readFileSync(path, "utf8"),
          readdir: readdirSync,
          readlink: readlinkSync,
          rename: renameSync,
          rm: rmSync,
          symlink: symlinkSync,
          unlink: unlinkSync,
        },
      },
    );
    await handlers.get("session_start")?.(
      {},
      {
        hasUI: false,
        cwd: "/workspace",
      },
    );
    const current = join(directory, "audit-2026-07-31.log");
    assert.ok(existsSync(current), "Rust should write the dated audit log");
    const contents = readFileSync(current, "utf8");
    const [first, second] = contents.trimEnd().split("\n");
    assert.equal(first, "legacy");
    assert.deepEqual(JSON.parse(second), {
      time: "2026-07-31T12:00:00.000Z",
      tool: "permissions",
      decision: "yolo_mode_activated",
      cwd: "/workspace",
    });
    assert.equal(readFileSync(join(directory, "audit.log"), "utf8"), contents);
    assert.equal(existsSync(legacy), false);
    assert.equal(existsSync(expired), false);
    assert.equal(existsSync(retained), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Rust closes the permission session without a TypeScript shutdown capability", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerToolPermissionsCallbacks(
      request: unknown,
      pi: unknown,
      bridge: unknown,
    ): { registrations: string[] };
  };
  const registrations: Array<{
    name: string;
    handler: (event: unknown, ctx: unknown) => unknown;
  }> = [];
  const toolCalls: Array<{ event: unknown; ctx: unknown }> = [];

  const response = registerBundledNative(
    native,
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "distinct-lifecycle-shutdowns",
    },
    {
      on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
        registrations.push({ name, handler });
      },
      registerCommand() {},
      registerEntryRenderer() {},
    },
    {
      ...NATIVE_NODE_HOST,
      authorizeToolCall(event: unknown, ctx: unknown) {
        toolCalls.push({ event, ctx });
        return { block: true, reason: "tool bridge remains delegated" };
      },
    },
  ) as { registrations: string[] };

  assert.deepEqual(response.registrations, [
    "session_start",
    "tool_call",
    "tool_result",
    "session_shutdown",
    "command:permissions",
  ]);
  assert.deepEqual(
    registrations.map(({ name }) => name),
    ["session_shutdown", "session_start", "tool_call", "tool_result"],
    "one scoped shutdown guard owns product cleanup",
  );
  const scopedShutdown = registrations[0];
  const toolCallHandler = registrations[2];
  const shutdownEvent = {};
  const shutdownContext = { sessionId: "test" };
  await scopedShutdown.handler(shutdownEvent, shutdownContext);
  await scopedShutdown.handler(shutdownEvent, shutdownContext);
  const toolCall = { toolName: "read", toolCallId: "lifecycle-slice" };
  const context = { cwd: "/tmp", hasUI: false };
  assert.deepEqual(await toolCallHandler.handler(toolCall, context), {
    block: true,
    reason: "Permission session is closed.",
  });
  assert.deepEqual(toolCalls, []);
});

test("Rust shutdown denies an active native prompt before its presenter confirms", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerToolPermissionsCallbacks(
      request: unknown,
      pi: unknown,
      bridge: unknown,
    ): unknown;
    decidePrompt(
      request: {
        version: number;
        operation: string;
        nonce: string;
        toolCallId: string;
        sessionId: string;
      },
      present: (toolCallId: string) => Promise<{ decision: "allow" | "deny" }>,
    ): Promise<{ decision: "allow" | "deny" }>;
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  registerBundledNative(
    native,
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "shutdown-active-prompt",
    },
    {
      on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(name, handler);
      },
      registerCommand() {},
      registerEntryRenderer() {},
    },
    { ...NATIVE_NODE_HOST, authorizeToolCall() {} },
  );
  let confirm!: (result: { decision: "allow" | "deny" }) => void;
  const confirmation = new Promise<{ decision: "allow" | "deny" }>(
    (resolve) => {
      confirm = resolve;
    },
  );
  const pending = native.decidePrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: "shutdown-active-prompt",
      toolCallId: "active-prompt",
      sessionId: "shutdown-test",
    },
    async () => confirmation,
  );
  let queuedPresented = false;
  const queued = native.decidePrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: "shutdown-queued-prompt",
      toolCallId: "queued-prompt",
      sessionId: "shutdown-test",
    },
    async () => {
      queuedPresented = true;
      return { decision: "allow" };
    },
  );

  try {
    const shutdown = handlers.get("session_shutdown")!(
      {},
      { sessionId: "shutdown-test" },
    );
    assert.ok(shutdown instanceof Promise);
    await shutdown;
    const deniedBeforeLateConfirmation = await Promise.race([
      pending.then((result) => result.decision === "deny"),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
    ]);
    assert.equal(deniedBeforeLateConfirmation, true);
    assert.equal((await queued).decision, "deny");
    assert.equal(queuedPresented, false);

    confirm({ decision: "allow" });
    assert.equal((await pending).decision, "deny");
  } finally {
    confirm({ decision: "deny" });
    await Promise.all([pending, queued]);
  }
});

test("Rust shutdown closes only prompts owned by its session", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerToolPermissionsCallbacks(
      request: unknown,
      pi: unknown,
      bridge: unknown,
    ): unknown;
    decidePrompt(
      request: {
        version: number;
        operation: string;
        nonce: string;
        toolCallId: string;
        sessionId: string;
      },
      present: (toolCallId: string) => Promise<{ decision: "allow" | "deny" }>,
    ): Promise<{ decision: "allow" | "deny" }>;
  };
  const shutdowns = new Map<
    string,
    (event: unknown, ctx: unknown) => unknown
  >();
  for (const sessionId of ["session-a", "session-b"]) {
    registerBundledNative(
      native,
      {
        version: NATIVE_CONTRACT_VERSION,
        operation: "register_callbacks",
        nonce: `session-scope-${sessionId}`,
      },
      {
        on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
          if (name === "session_shutdown") shutdowns.set(sessionId, handler);
        },
        registerCommand() {},
        registerEntryRenderer() {},
      },
      { ...NATIVE_NODE_HOST, authorizeToolCall() {} },
    );
  }
  let settleA!: (result: { decision: "allow" | "deny" }) => void;
  const presenterA = new Promise<{ decision: "allow" | "deny" }>((resolve) => {
    settleA = resolve;
  });
  let settleB!: (result: { decision: "allow" | "deny" }) => void;
  const presenterB = new Promise<{ decision: "allow" | "deny" }>((resolve) => {
    settleB = resolve;
  });
  let markBPresented!: () => void;
  const bPresentation = new Promise<void>((resolve) => {
    markBPresented = resolve;
  });
  const promptA = native.decidePrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: "session-scope-a",
      toolCallId: "session-a-call",
      sessionId: "session-a",
    },
    async () => presenterA,
  );
  const promptB = native.decidePrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: "session-scope-b",
      toolCallId: "session-b-call",
      sessionId: "session-b",
    },
    async () => {
      markBPresented();
      return presenterB;
    },
  );

  try {
    await shutdowns.get("session-a")!({}, { sessionId: "session-a" });
    assert.equal((await promptA).decision, "deny");
    const bOpened = await Promise.race([
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
      bPresentation.then(() => true),
    ]);
    assert.equal(bOpened, true);
    settleB({ decision: "allow" });
    assert.equal((await promptB).decision, "allow");
  } finally {
    settleA({ decision: "deny" });
    settleB({ decision: "deny" });
    await Promise.all([promptA, promptB]);
  }
});

test("production registration exposes a sample command that notifies the user", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerToolPermissionsCallbacks(
      request: unknown,
      pi: unknown,
      bridge: unknown,
    ): unknown;
  };
  const commands = new Map<
    string,
    { handler(args: string, ctx: unknown): unknown }
  >();
  const shutdownHandlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
  registerBundledNative(
    native,
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "sample-live",
    },
    {
      on(name: string, handler: () => unknown) {
        if (name === "session_shutdown") shutdownHandlers.push(handler);
      },
      registerCommand(
        name: string,
        options: { handler(args: string, ctx: unknown): unknown },
      ) {
        commands.set(name, options);
      },
      registerEntryRenderer() {},
    },
    { ...NATIVE_NODE_HOST, authorizeToolCall() {} },
  );
  const command = commands.get("registration-sample");
  assert.ok(command);
  const notices: string[] = [];
  await command.handler("", {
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
      notify(message: string) {
        notices.push(message);
      },
    },
  });
  assert.deepEqual(notices, ["Rust sample command works."]);
  for (const shutdown of shutdownHandlers) shutdown({}, {});
  assert.throws(() =>
    command.handler("", {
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
        notify() {},
      },
    }),
  );
});

test("direct registration installs a Rust-owned session callback without a bridge", () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerDirectCallbacks: (pi: unknown) => boolean;
  };
  const handlers = new Map<string, unknown>();
  const registered = native.registerDirectCallbacks({
    on(name: string, handler: unknown) {
      handlers.set(name, handler);
    },
    registerCommand() {},
    registerEntryRenderer() {},
  });
  assert.equal(registered, true);
  assert.equal(typeof handlers.get("session_info_changed"), "function");
});

test("direct registration installs a Rust-owned sample command without a bridge", () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerDirectCallbacks: (pi: unknown) => boolean;
  };
  const commands = new Map<string, unknown>();
  native.registerDirectCallbacks({
    on() {},
    registerCommand(name: string, options: unknown) {
      commands.set(name, options);
    },
    registerEntryRenderer() {},
  });
  assert.ok(commands.has("registration-sample"));
});

test("one shutdown revokes all direct-registration callbacks", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as { registerDirectCallbacks(pi: unknown): boolean };
  const handlers = new Map<
    string,
    Array<(event: unknown, context: unknown) => unknown>
  >();
  const commands = new Map<
    string,
    { handler(args: string, context: unknown): unknown }
  >();
  native.registerDirectCallbacks({
    on(name: string, handler: (event: unknown, context: unknown) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerCommand(
      name: string,
      options: { handler(args: string, context: unknown): unknown },
    ) {
      commands.set(name, options);
    },
    registerEntryRenderer() {},
  });
  const shutdown = handlers.get("session_shutdown") ?? [];
  assert.equal(shutdown.length, 1);
  const event = handlers.get("session_info_changed")?.[0];
  const command = commands.get("registration-sample");
  assert.ok(event);
  assert.ok(command);
  shutdown[0]({}, {});
  await assert.rejects(
    Promise.resolve(event({ type: "session_info_changed" }, {})),
  );
  assert.throws(() =>
    command.handler("", {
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
        notify() {},
      },
    }),
  );
});

test("Rust callback dispatches after tracer initialization returns", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerCallbackTracer: (pi: unknown) => boolean;
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const registered = native.registerCallbackTracer({
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(eventName, handler);
    },
    registerCommand() {},
    registerEntryRenderer() {},
  });

  assert.equal(registered, true);
  const handler = handlers.get("session_info_changed");
  assert.ok(handler);
  await Promise.resolve();
  assert.deepEqual(
    await handler(
      { type: "session_info_changed", name: "after initialization" },
      {},
    ),
    { name: "after initialization", dispatchCount: 1 },
  );
});

test("Rust tracer rejects malformed events without dispatching", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerCallbackTracer: (pi: unknown) => boolean;
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  native.registerCallbackTracer({
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(eventName, handler);
    },
    registerCommand() {},
    registerEntryRenderer() {},
  });
  const handler = handlers.get("session_info_changed");
  assert.ok(handler);
  assert.throws(() => handler({ type: "invalid", name: "ignored" }, {}));
  assert.deepEqual(
    await handler({ type: "session_info_changed", name: "valid" }, {}),
    { name: "valid", dispatchCount: 1 },
  );
});

test("session-scoped tracer installs shutdown before its event callbacks", () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as { registerCallbackTracer: (pi: unknown) => boolean };
  const registrations: string[] = [];
  native.registerCallbackTracer({
    on(eventName: string) {
      registrations.push(eventName);
    },
    registerCommand() {},
    registerEntryRenderer() {},
  });
  assert.deepEqual(registrations, ["session_shutdown", "session_info_changed"]);
});

test("Rust tracer releases session state at shutdown and rejects stale callbacks", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerCallbackTracer: (pi: unknown) => boolean;
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  native.registerCallbackTracer({
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(eventName, handler);
    },
    registerCommand() {},
    registerEntryRenderer() {},
  });
  const handler = handlers.get("session_info_changed");
  const shutdown = handlers.get("session_shutdown");
  assert.ok(handler);
  assert.ok(shutdown);
  assert.deepEqual(
    await handler(
      { type: "session_info_changed", name: "before shutdown" },
      {},
    ),
    { name: "before shutdown", dispatchCount: 1 },
  );
  assert.equal(await shutdown({}, {}), true);
  await assert.rejects(
    Promise.resolve(
      handler({ type: "session_info_changed", name: "after shutdown" }, {}),
    ),
  );
  assert.equal(await shutdown({}, {}), false);
});

test("shutdown during initialization prevents a live scoped registration", () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as { registerCallbackTracer: (pi: unknown) => boolean };
  const registrations: string[] = [];
  assert.throws(() =>
    native.registerCallbackTracer({
      on(
        eventName: string,
        handler: (event: unknown, ctx: unknown) => unknown,
      ) {
        registrations.push(eventName);
        if (eventName === "session_shutdown") handler({}, {});
      },
      registerCommand() {},
      registerEntryRenderer() {},
    }),
  );
  assert.deepEqual(registrations, ["session_shutdown"]);
});

test("failed tracer initialization leaves no live callback state", () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerCallbackTracer: (pi: unknown) => boolean;
  };
  let shutdown: ((event: unknown, ctx: unknown) => unknown) | undefined;
  assert.throws(() =>
    native.registerCallbackTracer({
      on(
        eventName: string,
        handler: (event: unknown, ctx: unknown) => unknown,
      ) {
        if (eventName === "session_shutdown") shutdown = handler;
        else throw new Error("registration failed");
      },
      registerCommand() {},
      registerEntryRenderer() {},
    }),
  );
  assert.ok(shutdown);
  assert.equal(shutdown({}, {}), false);
});

test("Rust tracer owns asynchronous dispatch after callback return", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerCallbackTracer: (pi: unknown) => boolean;
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  native.registerCallbackTracer({
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(eventName, handler);
    },
    registerCommand() {},
    registerEntryRenderer() {},
  });
  const handler = handlers.get("session_info_changed");
  assert.ok(handler);
  const pending = handler(
    { type: "session_info_changed", name: "asynchronous" },
    {},
  );
  assert.ok(pending instanceof Promise);
  assert.deepEqual(await pending, {
    name: "asynchronous",
    dispatchCount: 1,
  });
});

test("shutdown cancels Rust tracer work before its asynchronous dispatch", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerCallbackTracer: (pi: unknown) => boolean;
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  native.registerCallbackTracer({
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(eventName, handler);
    },
    registerCommand() {},
    registerEntryRenderer() {},
  });
  const handler = handlers.get("session_info_changed");
  const shutdown = handlers.get("session_shutdown");
  assert.ok(handler);
  assert.ok(shutdown);
  const pending = Promise.resolve(
    handler({ type: "session_info_changed", name: "pending" }, {}),
  );
  assert.equal(shutdown({}, {}), true);
  await assert.rejects(pending, /session state is unavailable/);
});

test("Rust tracer accepts the Pi session info changed event shape", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerCallbackTracer: (pi: unknown) => boolean;
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  native.registerCallbackTracer({
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(eventName, handler);
    },
    registerCommand() {},
    registerEntryRenderer() {},
  });
  const handler = handlers.get("session_info_changed");
  assert.ok(handler);
  assert.deepEqual(
    await handler({ type: "session_info_changed", name: "session" }, {}),
    { name: "session", dispatchCount: 1 },
  );
  assert.deepEqual(
    await handler({ type: "session_info_changed", name: undefined }, {}),
    { dispatchCount: 2 },
  );
});

test("real Pi extension runner invokes and shuts down Rust tracer", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  ) as {
    registerCallbackTracer: (pi: unknown) => boolean;
  };
  const directory = mkdtempSync(join(tmpdir(), "pi-tracer-runner-"));
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        assert.equal(native.registerCallbackTracer(pi), true);
      },
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    noTools: "all",
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(directory),
  });
  try {
    const extension = loader
      .getExtensions()
      .extensions.find((entry) => entry.handlers.has("session_info_changed"));
    assert.ok(extension);
    const tracer = extension.handlers.get("session_info_changed")?.[0];
    assert.ok(tracer);
    const errors: string[] = [];
    session.extensionRunner.onError((error) => errors.push(error.error));
    await session.extensionRunner.emit({
      type: "session_info_changed",
      name: "runner event",
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(
      await tracer(
        { type: "session_info_changed", name: "probe" },
        {} as never,
      ),
      {
        name: "probe",
        dispatchCount: 2,
      },
    );
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    await assert.rejects(
      Promise.resolve(
        tracer({ type: "session_info_changed", name: "stale" }, {} as never),
      ),
    );
  } finally {
    session.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("native registration falls back without installing duplicate callbacks", () => {
  const handlers: Array<string> = [];
  withNativeRegistrationModule(compatibleProbe, () => {
    const result = registerNativeToolPermissionsCallbacks({
      on(eventName: string) {
        handlers.push(eventName);
      },
    } as never);
    assert.equal(result.mode, "unavailable");
  });
  assert.deepEqual(handlers, []);
});

test("hasNativeRegistration identifies registered capabilities when native, false when unavailable", () => {
  assert.equal(
    hasNativeRegistration(
      { mode: "native", registrations: ["session_start", "tool_call"] },
      "session_start",
    ),
    true,
  );
  assert.equal(
    hasNativeRegistration(
      { mode: "native", registrations: ["session_start", "tool_call"] },
      "command:permissions",
    ),
    false,
  );
  assert.equal(
    hasNativeRegistration(
      { mode: "unavailable", reason: "disabled" },
      "session_start",
    ),
    false,
  );
});
