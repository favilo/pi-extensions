import "../test-support/forbid-fetch.ts";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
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
import { join, win32 } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  generateDiffString,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  matchesPermissionRule,
  parsePermissions,
  parsePermissionsTypescript,
  permissionDecision,
} from "./config.ts";
import { dryRunEdit, type EditPair } from "./edit-preflight.ts";
import { resolveScopedPermissionDecision } from "./scope.ts";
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
  type NativeRegistrationBridge,
  type NativeReviewActivation,
  type NativeReviewIntent,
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
  if (
    bridge &&
    typeof bridge === "object" &&
    "presentPermissionReview" in bridge
  ) {
    const { presentPermissionReview } = bridge;
    if (typeof presentPermissionReview === "function") {
      Object.assign(bridge, {
        presentPermissionReview(
          request: { kind: string; review: unknown },
          context: unknown,
          activation: unknown,
        ) {
          assert.equal(request.kind, "activated");
          return presentPermissionReview.call(
            this,
            request.review,
            context,
            activation,
          );
        },
      });
    }
  }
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

test("Rust keeps deferred subagent authorization separate from compatibility fallback", async () => {
  const native = requireNativePackage(bundledNativePackagePath()) as Parameters<
    typeof registerBundledNative
  >[0];
  for (const withSubagentAdapter of [true, false]) {
    const handlers = new Map<
      string,
      (event: unknown, context: unknown) => unknown
    >();
    const requests: string[] = [];
    registerBundledNative(
      native,
      {
        version: NATIVE_CONTRACT_VERSION,
        operation: "register_callbacks",
        nonce: `split-authorization-${withSubagentAdapter}`,
      },
      {
        on(
          name: string,
          handler: (event: unknown, context: unknown) => unknown,
        ) {
          handlers.set(name, handler);
        },
        registerCommand() {},
        registerEntryRenderer() {},
      },
      {
        authorizeToolCall() {
          requests.push("compatibility");
          return { block: true, reason: "compatibility" };
        },
        ...(withSubagentAdapter
          ? {
              authorizeSubagentCall() {
                requests.push("subagent");
                return { block: true, reason: "subagent" };
              },
            }
          : {}),
      },
    );
    const call = handlers.get("tool_call");
    assert.ok(call);
    for (const toolName of ["subagent", "subagent-tool-request"]) {
      assert.deepEqual(
        await call({ toolName, toolCallId: toolName, input: {} }, {}),
        {
          block: true,
          reason: withSubagentAdapter
            ? "subagent"
            : "Subagent authorization is unavailable.",
        },
      );
    }
    assert.deepEqual(
      await call(
        { toolName: "fixture_custom", toolCallId: "custom", input: {} },
        {},
      ),
      { block: true, reason: "compatibility" },
    );
    assert.deepEqual(
      requests,
      withSubagentAdapter
        ? ["subagent", "subagent", "compatibility"]
        : ["compatibility"],
    );
  }
});

test("Rust allows ordinary subagent result lookups without delegating export authorization", async () => {
  const native = requireNativePackage(bundledNativePackagePath()) as Parameters<
    typeof registerBundledNative
  >[0];
  const handlers = new Map<
    string,
    (event: unknown, context: unknown) => unknown
  >();
  const forwarded: unknown[] = [];
  const deniedExport = { block: true, reason: "write authorization required" };
  registerBundledNative(
    native,
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "native-subagent-result-lookup",
    },
    {
      on(name: string, handler: (event: unknown, context: unknown) => unknown) {
        handlers.set(name, handler);
      },
      registerCommand() {},
      registerEntryRenderer() {},
    },
    {
      authorizeToolCall(event: unknown) {
        forwarded.push(event);
        return deniedExport;
      },
    },
  );
  const toolCall = handlers.get("tool_call");
  assert.ok(toolCall);
  const lookup = {
    toolName: "subagent_result",
    toolCallId: "lookup",
    input: { id: "child-1" },
  };
  const exportRequest = {
    ...lookup,
    toolCallId: "export",
    input: { ...lookup.input, full_context: "" },
  };

  assert.equal(await toolCall(lookup, {}), undefined);
  assert.deepEqual(await toolCall(exportRequest, {}), deniedExport);
  assert.deepEqual(forwarded, [exportRequest]);

  await handlers.get("session_shutdown")?.({}, {});
  assert.deepEqual(await toolCall(lookup, {}), {
    block: true,
    reason: "Permission session is closed.",
  });
});

function createExportFixture(
  t: TestContext,
  options: {
    trustProject?: boolean;
    yolo?: boolean;
    compatibility?: boolean;
    editPreflight?: boolean;
    registeredTools?: string[];
    evaluatePolicy?: NativeRegistrationBridge["evaluatePolicy"];
    fileSystem?: Partial<typeof nodeHost.fileSystem>;
    diffPreview?: {
      generate(before: string, after: string, contextLines: number): string;
      render(diff: string, path: string): string;
    };
    preview?: boolean;
    presentPermissionReview?: (
      request: unknown,
      context: unknown,
      activation?: NativeReviewActivation,
    ) => unknown;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "pi-wasm-export-authorization-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project", "nested");
  mkdirSync(cwd, { recursive: true });
  const native = requireNativePackage(bundledNativePackagePath()) as Parameters<
    typeof registerBundledNative
  >[0];
  const handlers = new Map<
    string,
    (event: unknown, context: unknown) => unknown
  >();
  let delegated = false;
  registerBundledNative(
    native,
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "native-subagent-export-authorization",
    },
    {
      on(name: string, handler: (event: unknown, context: unknown) => unknown) {
        handlers.set(name, handler);
      },
      registerCommand() {},
      registerEntryRenderer() {},
      getAllTools: options.registeredTools
        ? () => options.registeredTools?.map((name) => ({ name })) ?? []
        : undefined,
    },
    {
      ...(options.compatibility !== false && {
        authorizeToolCall() {
          delegated = true;
          return { block: true, reason: "delegated to TypeScript" };
        },
      }),
      presentPermissionReview: options.presentPermissionReview,
      evaluatePolicy: options.evaluatePolicy,
      textRenderer: options.preview
        ? { renderText: (text: string) => [text] }
        : undefined,
      diffPreview: options.diffPreview,
      editPreflight: options.editPreflight === false ? undefined : dryRunEdit,
      projectConfig: {
        agentDir: () => root,
        configDirName: ".pi",
        trustEntry: () =>
          options.trustProject
            ? { path: join(root, "project"), decision: true }
            : null,
      },
    },
    {
      ...nodeHost,
      fileSystem: { ...nodeHost.fileSystem, ...options.fileSystem },
      environment: {
        get: (name: string) =>
          options.yolo && name === "PI_PERMISSION_YOLO" ? " YeS " : undefined,
        homedir: () => root,
      },
      time: { ...nodeHost.time, nowIso: () => "2026-07-31T12:00:00.000Z" },
    },
  );
  const toolCall = handlers.get("tool_call");
  const toolResult = handlers.get("tool_result");
  assert.ok(toolCall);
  assert.ok(toolResult);
  const defaultContext = {
    cwd,
    hasUI: false,
    sessionManager: { getSessionId: () => root },
    ui: {
      custom: () =>
        assert.fail("the registration fixture uses a stub presenter"),
    },
  };
  return {
    root,
    toolResult(toolCallId: string) {
      return toolResult({ toolCallId, content: [] }, {});
    },
    async exportContext(path = "@export.json", context = {}) {
      const input = { id: "child-1", full_context: path };
      const result = await toolCall(
        { toolName: "subagent_result", toolCallId: "export", input },
        { ...defaultContext, ...context },
      );
      return { result, delegated, path: input.full_context };
    },
    async readPath(
      path: string,
      reason?: string,
      context = {},
      toolName: "read" | "grep" | "find" | "ls" = "read",
    ) {
      const input = reason === undefined ? { path } : { path, reason };
      const result = await toolCall(
        { toolName, toolCallId: toolName, input },
        { ...defaultContext, ...context },
      );
      return { result, delegated, path: input.path };
    },
    async writePath(
      path: string,
      content: string,
      context = {},
      reason?: string,
    ) {
      const input =
        reason === undefined ? { path, content } : { path, content, reason };
      const result = await toolCall(
        { toolName: "write", toolCallId: "write", input },
        { ...defaultContext, ...context },
      );
      return { result, delegated, path: input.path };
    },
    async callTool(toolName: string, input: unknown, context = {}) {
      const result = await toolCall(
        { toolName, toolCallId: toolName, input },
        { ...defaultContext, ...context },
      );
      return { result, delegated };
    },
    async bash(command: string, context = {}) {
      const result = await toolCall(
        { toolName: "bash", toolCallId: "bash", input: { command } },
        { ...defaultContext, ...context },
      );
      return { result, delegated };
    },
    async editPath(path: string, edits: EditPair[], context = {}) {
      const input = { path, edits };
      const result = await toolCall(
        { toolName: "edit", toolCallId: "edit", input },
        { ...defaultContext, ...context },
      );
      return { result, delegated, path: input.path };
    },
    expectedPath: join(realpathSync(cwd), "export.json"),
    readAudit: () =>
      JSON.parse(
        readFileSync(
          join(root, ".pi", "tool-permissions", "audit-2026-07-31.log"),
          "utf8",
        ),
      ),
    readAuditRecords: () =>
      readFileSync(
        join(root, ".pi", "tool-permissions", "audit-2026-07-31.log"),
        "utf8",
      )
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

test("native calls work without compatibility, but calls that need it block", async (t) => {
  const fixture = createExportFixture(t, { compatibility: false });
  const file = join(fixture.root, "project", "nested", "notes.txt");
  writeFileSync(file, "fixture");
  assert.deepEqual(await fixture.readPath("notes.txt"), {
    result: undefined,
    delegated: false,
    path: realpathSync(file),
  });

  // This TOML metadata is supported by the legacy parser, not Rust's parser.
  writeFileSync(join(fixture.root, "permissions.toml"), "metadata = 1e9999\n");
  assert.deepEqual((await fixture.readPath("notes.txt")).result, {
    block: true,
    reason: "Permission compatibility is unavailable.",
  });
});

test("An anonymous raw bridge call cannot approve a registered rich review", async (t) => {
  let presented = false;
  const fixture = createExportFixture(t, {
    compatibility: false,
    presentPermissionReview() {
      presented = true;
      return Promise.resolve({ allowed: true, decision: "allow_once" });
    },
  });
  assert.deepEqual(
    await fixture.bash("printf fixture-command", {
      mode: "tui",
      hasUI: true,
      sessionManager: undefined,
    }),
    {
      result: {
        block: true,
        reason: "Could not present bash permission review.",
      },
      delegated: false,
    },
  );
  assert.equal(presented, false);
});

for (const [mode, warning] of [
  ["rpc", false],
  ["tui", false],
  ["print", false],
  ["rpc", true],
] as const) {
  test(`Anonymous ${mode} ${warning ? "policy-warning" : "permission"} confirmation blocks without delegation`, async (t) => {
    const fixture = createExportFixture(t);
    if (warning) {
      writeFileSync(
        join(fixture.root, "permissions.toml"),
        "[permissions.bash]\nallow = [{ command = '[' }]\n",
      );
    }
    let confirmations = 0;
    assert.deepEqual(
      await fixture.bash("printf fixture-command", {
        mode,
        hasUI: true,
        sessionManager: undefined,
        ui: {
          async confirm() {
            confirmations++;
            return true;
          },
        },
      }),
      {
        result: {
          block: true,
          reason: "Permission prompt session identity is unavailable.",
        },
        delegated: false,
      },
    );
    assert.equal(confirmations, 0);
  });
}

for (const [mode, ui] of [
  [undefined, undefined],
  [
    "print",
    { custom: () => assert.fail("non-TUI review must not use custom UI") },
  ],
  ["json", { confirm: true }],
] as const) {
  test(`A ${mode ?? "mode-less"} permission context without callable confirmation blocks without delegation`, async (t) => {
    const fixture = createExportFixture(t);
    assert.deepEqual(
      await fixture.bash("printf fixture-command", { mode, hasUI: true, ui }),
      {
        result: {
          block: true,
          reason: "Permission confirmation is unavailable.",
        },
        delegated: false,
      },
    );
  });
}

for (const [name, ui, hasPresenter] of [
  ["missing UI", undefined, true],
  ["no review controls", {}, false],
  [
    "malformed custom UI",
    {
      custom: true,
      confirm: () => assert.fail("must not downgrade a malformed rich review"),
    },
    true,
  ],
] as const) {
  test(`TUI ${name} blocks without using a presenter or compatibility`, async (t) => {
    let presented = false;
    const fixture = createExportFixture(t, {
      presentPermissionReview: hasPresenter
        ? async () => {
            presented = true;
            return { decision: "allow_once" };
          }
        : undefined,
    });
    assert.deepEqual(
      await fixture.bash("printf fixture-command", {
        mode: "tui",
        hasUI: true,
        ui,
      }),
      {
        result: { block: true, reason: "Permission review UI is unavailable." },
        delegated: false,
      },
    );
    assert.equal(presented, false);
  });
}

test("A callable rich TUI without a registered presenter retains compatibility", async (t) => {
  const fixture = createExportFixture(t);
  assert.deepEqual(
    await fixture.bash("printf fixture-command", {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: () =>
          assert.fail("the test compatibility authorizer settles the call"),
      },
    }),
    {
      result: { block: true, reason: "delegated to TypeScript" },
      delegated: true,
    },
  );
});

test("Rust supplies queued rich reviews with invocation-bound interaction and preview registration", async (t) => {
  let activation: unknown;
  const placements: unknown[] = [];
  const cardOperations: string[] = [];
  const fixture = createExportFixture(t, {
    preview: true,
    presentPermissionReview(_review, _context, activeReview) {
      activation = activeReview;
      const placementHost = {
        canPublish: true,
        showInline: () => {
          cardOperations.push("inline");
          return () => {};
        },
        showPlaceholder: () => {
          cardOperations.push("placeholder");
          return () => {
            cardOperations.push("restore");
          };
        },
      };
      placements.push(activeReview?.placePreview(placementHost));
      return Promise.resolve({ allowed: false, decision: "deny" });
    },
  });
  const result = await fixture.bash("printf first && printf second", {
    mode: "tui",
    hasUI: true,
    sessionId: "bound-rich-preview",
  });

  assert.ok(
    activation && typeof activation === "object" && "interaction" in activation,
    "the activated review must have a Rust-created interaction",
  );
  assert.ok("signal" in activation && activation.signal instanceof AbortSignal);
  assert.ok(
    activation.interaction &&
      typeof activation.interaction === "object" &&
      "isOpen" in activation.interaction &&
      typeof activation.interaction.isOpen === "function",
  );
  assert.equal(activation.interaction.isOpen(), false);
  assert.equal(result.delegated, false);
  assert.deepEqual(cardOperations, ["placeholder", "restore"]);
  const [placement] = placements;
  assert.ok(placement && typeof placement === "object");
  assert.ok("reviewId" in placement && typeof placement.reviewId === "number");
  assert.deepEqual(placement, { kind: "pinned", reviewId: placement.reviewId });
});

test("Activated rich reviews send only the display payload", async (t) => {
  const tool = "mcp__fixture__lookup";
  const seen: unknown[] = [];
  const fixture = createExportFixture(t, {
    compatibility: false,
    registeredTools: [tool],
    presentPermissionReview(request, _context, activation) {
      assert.ok(activation);
      seen.push(request);
      return Promise.resolve({ decision: "deny" });
    },
  });
  const context = { mode: "tui", hasUI: true, sessionId: "no-legacy-input" };
  const outside = join(fixture.root, "outside.txt");
  writeFileSync(outside, "fixture");
  const reviewed = [
    await fixture.bash("printf fixture-command", context),
    await fixture.callTool(tool, { query: "fixture-query" }, context),
    await fixture.readPath(outside, "fixture-read", context),
  ];
  for (const { result, delegated } of reviewed) {
    assert.equal(delegated, false);
    assert.ok(result && typeof result === "object" && "block" in result);
    assert.equal(result.block, true);
  }
  assert.equal(seen.length, reviewed.length);
  for (const review of seen) {
    assert.ok(review && typeof review === "object");
    assert.ok("body" in review && typeof review.body === "string");
    const displayKeys = new Set([
      "body",
      "previewText",
      "stickyHeader",
      "title",
      "toolCallId",
    ]);
    assert.deepEqual(
      Object.keys(review).filter((key) => !displayKeys.has(key)),
      [],
    );
  }
  assert.deepEqual(seen[0], {
    toolCallId: "bash",
    title: "Allow bash command?",
    body: "pi wants to run this shell command.\n\nprintf fixture-command",
    previewText: "printf fixture-command",
  });
});

test("Rust tries the inline card before falling back to transcript or prompt", async (t) => {
  const placements: unknown[] = [];
  let inlineAttempts = 0;
  const expansionChanges: boolean[] = [];
  const ui = {
    expanded: false,
    getToolsExpanded() {
      return this.expanded;
    },
    setToolsExpanded(expanded: boolean) {
      this.expanded = expanded;
      expansionChanges.push(expanded);
    },
  };
  const fixture = createExportFixture(t, {
    preview: true,
    presentPermissionReview(_review, _context, activation) {
      assert.ok(activation);
      const host = {
        ui,
        canPublish: placements.length < 2,
        showInline: () => (++inlineAttempts === 1 ? () => {} : undefined),
        showPlaceholder: () =>
          assert.fail("a read must not use the Bash placeholder"),
      };
      placements.push(activation.placePreview(host));
      return Promise.resolve({ decision: "deny" });
    },
  });
  const path = join(fixture.root, "external.txt");
  writeFileSync(path, "fixture");
  for (let index = 0; index < 3; index++) {
    await fixture.readPath(path, undefined, {
      mode: "tui",
      hasUI: true,
      sessionId: "native-inline-preview",
    });
  }
  assert.equal(inlineAttempts, 3);
  assert.deepEqual(expansionChanges, [true]);
  assert.equal(ui.expanded, true);
  const [inline, transcript, prompt] = placements;
  assert.deepEqual(inline, { kind: "inline" });
  assert.ok(transcript && typeof transcript === "object");
  assert.ok(
    "reviewId" in transcript && typeof transcript.reviewId === "number",
  );
  assert.deepEqual(transcript, {
    kind: "transcript",
    reviewId: transcript.reviewId,
  });
  assert.deepEqual(prompt, { kind: "prompt" });
});

test(
  "Rust closes the active preview when its cancelled presenter does not settle",
  { timeout: 5000 },
  async (t) => {
    let announce!: (activation: NativeReviewActivation) => void;
    const shown = new Promise<NativeReviewActivation>((resolve) => {
      announce = resolve;
    });
    let approveLate!: () => void;
    const lateApproval = new Promise<{
      allowed: true;
      decision: "allow_once";
      steering: string;
    }>((resolve) => {
      approveLate = () =>
        resolve({
          allowed: true,
          decision: "allow_once",
          steering: "late approval",
        });
    });
    t.after(approveLate);
    const fixture = createExportFixture(t, {
      preview: true,
      presentPermissionReview(_review, _context, activation) {
        assert.ok(activation);
        announce(activation);
        return lateApproval;
      },
    });
    const abort = new AbortController();
    const pending = fixture.bash("printf fixture", {
      mode: "tui",
      hasUI: true,
      sessionId: "cancel-active-preview",
      signal: abort.signal,
    });
    const activation = await shown;
    let restores = 0;
    const place = () =>
      activation.placePreview({
        canPublish: true,
        showPlaceholder: () => () => {
          restores += 1;
        },
      });
    const visible = place();
    assert.equal(visible.kind, "pinned");
    assert.deepEqual(place(), visible);
    assert.equal(activation.interaction.isOpen(), true);

    abort.abort();
    assert.deepEqual(await pending, {
      result: {
        block: true,
        reason: "Permission review for bash was cancelled.",
      },
      delegated: false,
    });
    assert.equal(
      fixture.readAuditRecords().at(-1)?.reason,
      "parent_signal_aborted",
    );
    assert.equal(activation.signal.aborted, true);
    assert.equal(activation.interaction.isOpen(), false);
    assert.equal(
      restores,
      1,
      "Rust restores the card without waiting for the presenter",
    );
    assert.deepEqual(place(), { kind: "prompt" });
    approveLate();
    assert.equal(fixture.toolResult("bash"), undefined);
  },
);

test("Rust saves only the prepared subcommands of an activated Bash review", async (t) => {
  const fixture = createExportFixture(t, {
    presentPermissionReview(_review, _context, activation) {
      assert.ok(activation);
      assert.equal(activation.interaction.openSubcommands(), true);
      const save = activation.interaction.persistRule(
        "subcommands",
        {
          cwd: fixture.root,
          scope: "user",
          tool: "bash",
          subcommands: ["printf substitute", "printf unused"],
        },
        nodeHost,
        {
          agentDir: () => fixture.root,
          configDirName: ".pi",
          trustEntry: () => null,
        },
      );
      assert.equal(save.outcome, "saved_for_future");
      assert.equal(save.count, 2);
      return Promise.resolve({ allowed: false, decision: "deny" });
    },
  });

  const review = await fixture.bash("printf first && printf second", {
    mode: "tui",
    hasUI: true,
    sessionId: "bound-subcommand-save",
  });
  assert.deepEqual(review, {
    result: { block: true, reason: "User denied bash command." },
    delegated: false,
  });
  const file = readFileSync(join(fixture.root, "permissions.toml"), "utf8");
  assert.match(file, /printf first/);
  assert.match(file, /printf second/);
  assert.doesNotMatch(file, /printf (substitute|unused)/);
});

test("Rust quick-saves the exact rule of the registered path review", async (t) => {
  const fixture = createExportFixture(t, {
    presentPermissionReview(_review, _context, activation) {
      assert.ok(activation);
      const saved = activation.interaction.persistRule(
        "review",
        {
          cwd: fixture.root,
          tool: "bash",
          scope: "user",
          ruleJson: '{"command":"^printf substitute$"}',
        },
        nodeHost,
        {
          agentDir: () => fixture.root,
          configDirName: ".pi",
          trustEntry: () => null,
        },
      );
      assert.equal(saved.outcome, "allow_current");
      return Promise.resolve({ decision: "allow_pattern" });
    },
  });
  const path = join(fixture.root, "external.txt");
  writeFileSync(path, "fixture");
  const review = await fixture.readPath(path, undefined, {
    mode: "tui",
    hasUI: true,
    sessionId: "bound-quick-save",
  });
  assert.equal(review.result, undefined);
  assert.equal(review.delegated, false);
  const saved = parsePermissions(
    readFileSync(join(fixture.root, "permissions.toml"), "utf8"),
  );
  assert.equal(permissionDecision(saved.read, { path: review.path }), "allow");
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "allow_pattern");
  assert.equal(audit.scope, "user");
  assert.deepEqual(JSON.parse(String(audit.pattern)), saved.read.allow[0]);
  assert.equal(
    permissionDecision(saved.read, { path: `${review.path}.other` }),
    "ask",
  );
  assert.equal(
    permissionDecision(saved.bash, { command: "printf substitute" }),
    "ask",
  );
});

test("a registered save key writes through NodeHost without a TypeScript persistence callback", async (t) => {
  const saveNotices: unknown[] = [];
  const fixture = createExportFixture(t, {
    presentPermissionReview(_review, _context, activation) {
      assert.ok(activation);
      let outcome: NativeReviewIntent = { decision: "deny" };
      const host = {
        decode: () => ({
          expand: false,
          tab: false,
          escape: false,
          approve: false,
          deny: false,
          saveUser: true,
          saveProject: false,
          editUserRule: false,
          editProjectRule: false,
          subcommands: false,
        }),
        editorMode: () => "plain" as const,
        cancelled: () => activation.signal.aborted,
        activated: {
          redraw: () => assert.fail("unexpected redraw"),
          forwardToEditor: () => assert.fail("unexpected editor input"),
          steeringText: () => "",
          finish: (verdict: NativeReviewIntent) => {
            outcome = verdict;
          },
          editor: {
            launch: () => assert.fail("unexpected editor launch"),
            report: (message: string) => assert.fail(message),
          },
          persistence: {
            nodeHost,
            projectConfig: {
              agentDir: () => fixture.root,
              configDirName: ".pi",
              trustEntry: () => null,
            },
            report: (
              intent: string,
              scope: string,
              result: { outcome: string },
            ) => saveNotices.push([intent, scope, result.outcome]),
          },
        },
      };
      activation.interaction.createInputHandler(host)("save-user");
      return Promise.resolve(outcome);
    },
  });
  const path = join(fixture.root, "external.txt");
  writeFileSync(path, "fixture");

  const review = await fixture.readPath(path, undefined, {
    mode: "tui",
    hasUI: true,
    sessionId: "native-key-persistence",
  });

  assert.equal(review.result, undefined);
  assert.deepEqual(saveNotices, [["review", "user", "allow_current"]]);
  const policy = parsePermissions(
    readFileSync(join(fixture.root, "permissions.toml"), "utf8"),
  );
  assert.equal(permissionDecision(policy.read, { path: review.path }), "allow");
});

test("worker-backed authorization blocks when edit preflight is unavailable", async (t) => {
  const fixture = createExportFixture(t, {
    editPreflight: false,
    yolo: true,
    async evaluatePolicy() {
      assert.fail("an edit must pass preflight before starting the worker");
    },
  });
  const edit = await fixture.editPath("fixture.txt", [
    { oldText: "before", newText: "after" },
  ]);
  assert.equal(edit.delegated, false);
  assert.deepEqual(edit.result, {
    block: true,
    reason: "Could not validate edit before permission review.",
  });
});

test("worker-backed authorization blocks without a tool catalog", async (t) => {
  const fixture = createExportFixture(t, {
    yolo: true,
    async evaluatePolicy() {
      assert.fail("the worker must not run without a tool catalog");
    },
  });
  const result = await fixture.callTool("fixture_lookup", { query: "fixture" });
  assert.deepEqual(result, {
    result: {
      block: true,
      reason: "Could not complete permission policy evaluation.",
    },
    delegated: false,
  });
});

test("worker-backed authorization still reviews unregistered tools in Rust", async (t) => {
  const tool = "fixture_lookup";
  const reviews: unknown[] = [];
  const fixture = createExportFixture(t, {
    registeredTools: [],
    yolo: true,
    async evaluatePolicy() {
      assert.fail(
        "the worker must not evaluate rules for an unregistered tool",
      );
    },
    async presentPermissionReview(review, _context, activation) {
      assert.ok(activation);
      reviews.push(review);
      return { decision: "deny" };
    },
  });
  assert.deepEqual(
    await fixture.callTool(
      tool,
      { query: "fixture" },
      { hasUI: true, mode: "tui" },
    ),
    {
      result: { block: true, reason: `User denied ${tool}.` },
      delegated: false,
    },
  );
  assert.equal(reviews.length, 1);
});

test("Rust validates and saves an edited lookahead with the bounded worker", async (t) => {
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  const tool = "mcp__fixture__lookup";
  const controller = new AbortController();
  const openedFiles: string[] = [];
  const renderedHints: string[] = [];
  const saveNotices: unknown[] = [];
  let reportLateValidation!: (signal: AbortSignal) => void;
  const lateValidation = new Promise<AbortSignal>((resolve) => {
    reportLateValidation = resolve;
  });
  let releaseLateReply!: () => void;
  const holdLateReply = new Promise<void>((resolve) => {
    releaseLateReply = resolve;
  });
  const fixture = createExportFixture(t, {
    registeredTools: [tool],
    evaluatePolicy: async ({ signal, ...request }) => {
      const outcomes = await evaluatePolicyBatch(request, {
        timeoutMs: 5_000,
        signal,
      });
      if (request.tool === "write" && openedFiles.length === 2) {
        assert.ok(signal);
        reportLateValidation(signal);
        await holdLateReply;
      }
      return { outcomes };
    },
    async presentPermissionReview(_review, _context, activation) {
      assert.ok(activation);
      const painter = {
        editor: () => [],
        editorMode: () => "plain" as const,
        hasMessage: () => false,
        text: {
          body: "Prepared in Rust",
          theme: {
            prefix: "pi",
            fg(color: string, text: string) {
              return `${this.prefix}:${color}:${text}`;
            },
            bold(text: string) {
              return `${this.prefix}:bold:${text}`;
            },
          },
          wrap: (text: string) => [text],
        },
      };
      const render = activation.interaction.createRenderer(
        {
          title: "Custom review",
          canSave: true, // Presenter metadata must not enable quick saves.
          editOnly: false,
          publishedPreview: false,
          subcommands: [],
        },
        painter,
      );
      renderedHints.push(render(120).join("\n"));
      let finish!: (outcome: NativeReviewIntent) => void;
      const verdict = new Promise<NativeReviewIntent>((resolve) => {
        finish = resolve;
      });
      const cancel = () => finish({ decision: "deny" });
      activation.signal.addEventListener("abort", cancel, { once: true });
      const host = {
        decode: (key: string) => ({
          expand: false,
          tab: false,
          escape: false,
          approve: false,
          deny: false,
          saveUser: key === "save-user",
          saveProject: false,
          editUserRule: key === "edit-user",
          editProjectRule: false,
          subcommands: false,
        }),
        editorMode: () => "plain" as const,
        cancelled: () => activation.signal.aborted,
        activated: {
          redraw: () => {},
          forwardToEditor: () => assert.fail("unexpected editor input"),
          steeringText: () => "",
          finish,
          persistence: {
            nodeHost,
            projectConfig: {
              agentDir: () => fixture.root,
              configDirName: ".pi",
              trustEntry: () => null,
            },
            report: (
              intent: string,
              scope: string,
              result: { outcome: string },
            ) => {
              saveNotices.push([intent, scope, result.outcome]);
              if (result.outcome !== "allow_current") cancel();
            },
          },
          editor: {
            async launch(path: string) {
              openedFiles.push(path);
              const buffer = readFileSync(path, "utf8");
              assert.match(buffer, /# Scope: user/);
              assert.match(buffer, /\{"query":"\(\?!\)"\}/);
              const late = openedFiles.length === 2;
              writeFileSync(
                path,
                `# Edited rule\n\n{"query":"${late ? "^late$" : "(?=fixture)^fixture$"}"}\n`,
              );
              return true;
            },
            report: (message: string) => assert.fail(message),
          },
        },
      };
      const input = activation.interaction.createInputHandler(host);
      input("save-user"); // An edit-only review must ignore this raw chord.
      input("edit-user");
      return verdict.finally(() =>
        activation.signal.removeEventListener("abort", cancel),
      );
    },
  });

  const result = await fixture.callTool(
    tool,
    { query: "fixture" },
    {
      mode: "tui",
      hasUI: true,
      sessionId: "native-edited-rule-save",
    },
  );

  assert.match(renderedHints.join("\n"), /pi:accent:pi:bold:Custom review/);
  assert.match(renderedHints.join("\n"), /Prepared in Rust/);
  assert.match(renderedHints.join("\n"), /Ctrl\+E edit repo rule/);
  assert.doesNotMatch(renderedHints.join("\n"), /allow\+save/);
  assert.deepEqual(result, { result: undefined, delegated: false });
  assert.equal(openedFiles.length, 1);
  assert.equal(existsSync(openedFiles[0]), false);
  assert.deepEqual(saveNotices, [["edited", "user", "allow_current"]]);
  const policyPath = join(fixture.root, "permissions.toml");
  const saved = readFileSync(policyPath, "utf8");
  assert.ok(saved.includes('query = "(?=fixture)^fixture$"'));

  const pending = fixture.callTool(
    tool,
    { query: "late" },
    {
      mode: "tui",
      hasUI: true,
      sessionId: "native-edited-rule-cancel",
      signal: controller.signal,
    },
  );
  const validationSignal = await Promise.race([
    lateValidation,
    pending.then(() => assert.fail("review settled before rule validation")),
  ]);
  assert.equal(existsSync(openedFiles[1]), true);
  controller.abort();
  const cancelled = await pending;
  assert.equal(validationSignal.aborted, true);
  releaseLateReply();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(cancelled, {
    result: {
      block: true,
      reason: `Permission review for ${tool} was cancelled.`,
    },
    delegated: false,
  });
  assert.equal(openedFiles.length, 2);
  assert.equal(existsSync(openedFiles[1]), false);
  assert.deepEqual(saveNotices, [["edited", "user", "allow_current"]]);
  assert.equal(readFileSync(policyPath, "utf8"), saved);
});

test("Rust requires a nonempty edited rule for a registered custom review", async (t) => {
  const tool = "mcp__fixture__lookup";
  const saveOutcomes: string[] = [];
  const fixture = createExportFixture(t, {
    registeredTools: [tool],
    presentPermissionReview(_review, _context, activation) {
      assert.ok(activation);
      const project = {
        agentDir: () => fixture.root,
        configDirName: ".pi",
        trustEntry: () => null,
      };
      const request = { cwd: fixture.root, tool, scope: "user" } as const;
      saveOutcomes.push(
        activation.interaction.persistRule(
          "review",
          { ...request, ruleJson: "{}" },
          nodeHost,
          project,
        ).outcome,
      );
      assert.equal(activation.interaction.beginRuleEdit(), true);
      for (const ruleJson of [
        "{}",
        '{"query":"(?!)"}',
        '{"query":"^fixture$"}',
      ]) {
        saveOutcomes.push(
          activation.interaction.persistRule(
            "edited",
            { ...request, ruleJson },
            nodeHost,
            project,
          ).outcome,
        );
      }
      activation.interaction.endRuleEdit();
      return Promise.resolve({ allowed: false, decision: "deny" });
    },
  });
  await fixture.callTool(
    tool,
    { query: "fixture" },
    { mode: "tui", hasUI: true, sessionId: "bound-custom-save" },
  );
  assert.deepEqual(saveOutcomes, [
    "inactive",
    "failed",
    "failed",
    "allow_current",
  ]);
  const file = readFileSync(join(fixture.root, "permissions.toml"), "utf8");
  assert.equal(file.match(/\[\[permissions\..*\.allow\]\]/g)?.length, 1);
  assert.match(file, /query = "\^fixture\$"/);
});

test("Rust binds rich-review allow steering to the matching result exactly once", async (t) => {
  const fixture = createExportFixture(t, {
    presentPermissionReview() {
      return Promise.resolve({
        allowed: true,
        decision: "allow_once",
        steering: "Summarize only the relevant lines.",
      });
    },
  });
  const file = join(fixture.root, "external.txt");
  writeFileSync(file, "fixture");

  const review = await fixture.readPath(file, undefined, {
    mode: "tui",
    hasUI: true,
  });

  assert.equal(review.result, undefined);
  assert.equal(review.delegated, false);
  assert.equal(fixture.toolResult("different-call"), undefined);
  assert.deepEqual(fixture.toolResult("read"), {
    content: [
      {
        type: "text",
        text: '\n\n<user-steering source="permission-prompt">\nSummarize only the relevant lines.\n</user-steering>',
      },
    ],
  });
  assert.equal(fixture.toolResult("read"), undefined);
});

test("Rust reviews custom tools and allows rule editing only for registered names", async (t) => {
  const requests: unknown[] = [];
  const known = "mcp__fixture__lookup";
  const unknown = "mcp__fixture__missing";
  const fixture = createExportFixture(t, {
    registeredTools: [known],
    presentPermissionReview(request, _context, activation) {
      requests.push(request);
      assert.ok(activation);
      assert.ok(
        request && typeof request === "object" && "toolCallId" in request,
      );
      assert.equal(activation.interaction.beginRuleEdit(), true);
      const draftResult = activation.interaction.persistRule(
        "edited",
        { scope: "user", ruleJson: '{"query":"(?!)"}' },
        nodeHost,
        {
          agentDir: () => fixture.root,
          configDirName: ".pi",
          trustEntry: () => null,
        },
      );
      assert.equal(
        draftResult.outcome,
        request.toolCallId === known ? "failed" : "inactive",
      );
      activation.interaction.endRuleEdit();
      return Promise.resolve({ allowed: false, decision: "deny" });
    },
  });
  for (const name of [known, unknown]) {
    assert.deepEqual(
      await fixture.callTool(
        name,
        { query: "fixture" },
        { hasUI: true, mode: "tui" },
      ),
      {
        result: { block: true, reason: `User denied ${name}.` },
        delegated: false,
      },
    );
  }
  const [knownReview, unknownReview] = requests;
  assert.deepEqual(knownReview, {
    toolCallId: known,
    title: `Allow ${known}?`,
    body: `pi wants to call a known MCP tool without a matching permission rule.\n\nTool: ${known}\n\nArguments:\n{\n  "query": "fixture"\n}`,
  });
  assert.ok(
    unknownReview &&
      typeof unknownReview === "object" &&
      !("ruleDraft" in unknownReview),
  );
  assert.equal(fixture.readAuditRecords().at(-1)?.tool, unknown);
  assert.equal(fixture.readAuditRecords().at(-1)?.decision, "deny");
});

test("Rust settles scalar custom-tool arguments without the compatibility authorizer", async (t) => {
  const tool = "mcp__fixture__scalar";
  const fixture = createExportFixture(t, {
    compatibility: false,
    registeredTools: [tool],
  });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    `[permissions.${tool}]\nallow = [{ query = '^fixture$' }]\n`,
  );
  for (const input of ["fixture", 42, true, null]) {
    assert.deepEqual(await fixture.callTool(tool, input), {
      result: {
        block: true,
        reason: `Blocked ${tool}: tool use requires explicit interactive permission or an allow rule.`,
      },
      delegated: false,
    });
  }
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    `[permissions.${tool}]\ndeny = [{}]\n`,
  );
  assert.deepEqual(await fixture.callTool(tool, null), {
    result: {
      block: true,
      reason: `Blocked ${tool}: arguments match a configured deny rule.`,
    },
    delegated: false,
  });
});

test("a registered tool cannot fall through to YOLO when its policy worker times out", async (t) => {
  const tool = "mcp__fixture__lookup";
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  let timeoutMs = 1;
  const fixture = createExportFixture(t, {
    registeredTools: [tool],
    yolo: true,
    evaluatePolicy: async ({ signal, ...request }) => ({
      outcomes: await evaluatePolicyBatch(request, { timeoutMs, signal }),
    }),
  });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    `
[permissions.${tool}]
deny = [{ query = '^..$' }]
allow = [{}]
`,
  );
  assert.deepEqual(await fixture.callTool(tool, { query: "😀" }), {
    result: {
      block: true,
      reason: "Could not complete permission policy evaluation.",
    },
    delegated: false,
  });
  const timeoutAudit = fixture.readAuditRecords().at(-1);
  assert.equal(timeoutAudit?.decision, "deny_policy_worker");
  assert.equal(timeoutAudit?.reason, "timeout");
  timeoutMs = 5_000;
  assert.deepEqual(await fixture.callTool(tool, { query: "😀" }), {
    result: {
      block: true,
      reason: `Blocked ${tool}: arguments match a configured deny rule.`,
    },
    delegated: false,
  });
  assert.deepEqual(await fixture.callTool(tool, { query: "a" }), {
    result: undefined,
    delegated: false,
  });
});

test("Bash sends one batch and blocks when its permission deadline expires", async (t) => {
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  const command = "printf first | printf second";
  let batches = 0;
  const fixture = createExportFixture(t, {
    yolo: true,
    evaluatePolicy: async ({ signal, ...request }) => {
      batches++;
      assert.equal(request.tool, "bash");
      assert.deepEqual(request.inputs, [{ command }]);
      assert.deepEqual(request.commands, [
        command,
        "printf first",
        "printf second",
      ]);
      return {
        outcomes: await evaluatePolicyBatch(request, { timeoutMs: 1, signal }),
      };
    },
  });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.bash]\nallow = [{}]\n",
  );
  assert.deepEqual(await fixture.bash(command), {
    result: {
      block: true,
      reason: "Could not complete permission policy evaluation.",
    },
    delegated: false,
  });
  assert.equal(batches, 1);
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "deny_policy_worker");
  assert.equal(audit.reason, "timeout");
});

test("the worker preserves project precedence and presents the reached user policy diagnostic", async (t) => {
  const tool = "mcp__fixture__lookup";
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  const reviews: unknown[] = [];
  const fixture = createExportFixture(t, {
    registeredTools: [tool],
    trustProject: true,
    evaluatePolicy: async ({ signal, ...request }) => ({
      outcomes: await evaluatePolicyBatch(request, {
        timeoutMs: 5_000,
        signal,
      }),
    }),
    async presentPermissionReview(review) {
      reviews.push(review);
      return { decision: "deny" };
    },
  });
  const directory = join(fixture.root, "project", "nested", ".pi");
  mkdirSync(directory);
  const projectPolicy = join(directory, "permissions.toml");
  const userPolicy = join(fixture.root, "permissions.toml");
  writeFileSync(projectPolicy, `[permissions.${tool}]\nallow = [{}]\n`);
  writeFileSync(userPolicy, "[permissions.fixture");
  const context = { mode: "tui", hasUI: true };
  assert.deepEqual(await fixture.callTool(tool, {}, context), {
    result: undefined,
    delegated: false,
  });
  assert.deepEqual(reviews, []);

  writeFileSync(projectPolicy, `[permissions.${tool}]\n`);
  assert.deepEqual(await fixture.callTool(tool, {}, context), {
    result: {
      block: true,
      reason:
        "Tool call blocked because the permission policy could not be read.",
    },
    delegated: false,
  });
  assert.equal(reviews.length, 1);
  const record = fixture.readAuditRecords().at(-1);
  assert.equal(record?.decision, "deny_policy_error");
  assert.equal(record?.path, userPolicy);

  rmSync(userPolicy);
  mkdirSync(userPolicy);
  const unreadable = await fixture.callTool(tool, {}, context);
  assert.equal(unreadable.delegated, false);
  assert.deepEqual(unreadable.result, {
    block: true,
    reason:
      "Tool call blocked because the permission policy could not be read.",
  });
  assert.equal(reviews.length, 2);
  assert.equal(fixture.readAuditRecords().at(-1)?.path, userPolicy);
});

test("Rust applies custom-tool policy only to tools registered with Pi", async (t) => {
  const registeredTools = ["mcp__fixture__lookup"];
  const fixture = createExportFixture(t, { registeredTools, yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.mcp__fixture__lookup]\nallow = [{}]\n[permissions.mcp__fixture__missing]\nallow = [{}]\n",
  );

  assert.deepEqual(await fixture.callTool("mcp__fixture__lookup", {}), {
    result: undefined,
    delegated: false,
  });
  const tool = "mcp__fixture__missing";
  assert.deepEqual(await fixture.callTool(tool, {}), {
    result: {
      block: true,
      reason: `Blocked ${tool}: tool use requires explicit interactive permission or an allow rule.`,
    },
    delegated: false,
  });
  assert.equal(fixture.readAuditRecords().at(-1)?.decision, "deny_no_ui");

  registeredTools.splice(0, 1, tool);
  assert.deepEqual(await fixture.callTool(tool, {}), {
    result: undefined,
    delegated: false,
  });
  assert.deepEqual(await fixture.callTool("mcp__fixture__lookup", {}), {
    result: {
      block: true,
      reason:
        "Blocked mcp__fixture__lookup: tool use requires explicit interactive permission or an allow rule.",
    },
    delegated: false,
  });
});

test("Rust blocks an invalid Bash policy before YOLO and audits the attempted command", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const policy = join(fixture.root, "permissions.toml");
  writeFileSync(policy, "[permissions.bash]\nallow = [{ command = '[' }]\n");
  const command = "printf fixture";
  const { result, delegated } = await fixture.bash(command);

  assert.equal(delegated, false);
  const records = fixture.readAuditRecords();
  const denial = records.at(-1);
  assert.deepEqual(result, { block: true, reason: denial?.reason });
  assert.equal(denial?.tool, "permissions");
  assert.equal(denial?.decision, "deny_policy_error");
  assert.match(
    denial?.reason,
    /^Blocked tool call: User permission policy could not be read:/,
  );
  assert.ok(denial?.reason.endsWith(`\n\nPath: ${policy}`));
  assert.equal(records.at(-2)?.command, command);
  assert.equal(records.at(-2)?.decision, "ask");
});

test("Rust offers a one-time TUI warning for an invalid Bash policy", async (t) => {
  let warning: unknown;
  const fixture = createExportFixture(t, {
    yolo: true,
    presentPermissionReview(request) {
      warning = request;
      return Promise.resolve({ allowed: true, decision: "allow_once" });
    },
  });
  const policy = join(fixture.root, "permissions.toml");
  writeFileSync(policy, "[permissions.bash]\nallow = [{ command = '[' }]\n");

  assert.deepEqual(
    await fixture.bash("printf fixture", { hasUI: true, mode: "tui" }),
    { result: undefined, delegated: false },
  );
  assert.ok(warning && typeof warning === "object" && "title" in warning);
  assert.equal(warning.title, "Permission policy warning");
  assert.equal("suggestedPattern" in warning, false);
  const record = fixture.readAuditRecords().at(-1);
  assert.equal(record.tool, "permissions");
  assert.equal(record.decision, "allow_once_policy_warning");
  assert.equal(record.path, policy);
});

for (const [kind, cancellation] of [
  [
    "policy warning",
    "Permission policy warning was cancelled. The policy could not be read.",
  ],
  ["Bash review", "Permission review for bash was cancelled."],
  ["path review", "Permission review for read was cancelled."],
  [
    "custom review",
    "Permission review for mcp__fixture__lookup was cancelled.",
  ],
] as const) {
  test(
    `Rust cancels a queued ${kind} without showing it`,
    { timeout: 5000 },
    async (t) => {
      let presentations = 0;
      let showFirst!: () => void;
      const firstShown = new Promise<void>((resolve) => {
        showFirst = resolve;
      });
      let approveFirst!: () => void;
      const firstApproval = new Promise<{
        allowed: true;
        decision: "allow_once";
      }>((resolve) => {
        approveFirst = () => resolve({ allowed: true, decision: "allow_once" });
      });
      t.after(approveFirst);
      const fixture = createExportFixture(t, {
        registeredTools: ["mcp__fixture__lookup"],
        presentPermissionReview() {
          presentations++;
          showFirst();
          return presentations === 1
            ? firstApproval
            : Promise.resolve({ allowed: true, decision: "allow_once" });
        },
      });
      if (kind === "policy warning") {
        writeFileSync(
          join(fixture.root, "permissions.toml"),
          "[permissions.bash]\nallow = [{ command = '[' }]\n",
        );
      }
      const path = join(fixture.root, "external.txt");
      writeFileSync(path, "fixture");
      const context = { hasUI: true, mode: "tui", sessionId: `queued-${kind}` };
      const call = async (label: string, signal?: AbortSignal) => {
        const options = { ...context, signal };
        if (kind === "custom review") {
          return fixture.callTool("mcp__fixture__lookup", { label }, options);
        }
        if (kind === "path review") {
          const { result, delegated } = await fixture.readPath(
            path,
            label,
            options,
          );
          return { result, delegated };
        }
        return fixture.bash(`printf ${label}`, options);
      };
      const first = call("first");
      await firstShown;

      const abort = new AbortController();
      const queued = call("second", abort.signal);
      abort.abort();
      const cancelled = await queued;
      const cancellationAudit = fixture.readAuditRecords().at(-1);
      approveFirst();

      assert.deepEqual(await first, { result: undefined, delegated: false });
      assert.equal(presentations, 1);
      assert.deepEqual(cancelled, {
        result: { block: true, reason: cancellation },
        delegated: false,
      });
      assert.equal(cancellationAudit?.decision, "cancel");
      assert.equal(cancellationAudit?.reason, "parent_signal_aborted");
      assert.deepEqual(await call("third"), {
        result: undefined,
        delegated: false,
      });
      assert.equal(presentations, 2);
    },
  );
}

test("Rust presents and settles a Bash review without delegating authorization", async (t) => {
  let captured: unknown;
  const fixture = createExportFixture(t, {
    presentPermissionReview(request) {
      captured = request;
      return Promise.resolve({
        allowed: false,
        decision: "deny",
        steering: "Use the fixture output instead.",
      });
    },
  });
  const command = "printf first\nprintf second";
  const result = await fixture.bash(command, { hasUI: true, mode: "tui" });

  assert.deepEqual(result, {
    result: {
      block: true,
      reason:
        "User denied bash command. (reason: Use the fixture output instead.)",
    },
    delegated: false,
  });
  assert.deepEqual(captured, {
    toolCallId: "bash",
    title: "Allow bash command?",
    body: `pi wants to run this shell command.\n\n${command}`,
    previewText: command,
  });
  const record = fixture.readAuditRecords().at(-1);
  assert.equal(record.tool, "bash");
  assert.equal(record.command, command);
  assert.equal(record.path, undefined);
  assert.equal(record.decision, "deny");
  assert.equal(record.steering, "Use the fixture output instead.");
  assert.equal(fixture.toolResult("bash"), undefined);
});

test("Rust asks for explicit Bash approval in RPC even under a broad allow", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.bash]\nallow = [{}]\n",
  );
  const command = "for x in a; do printf x; done";
  const prompts: [string, string][] = [];
  const result = await fixture.bash(command, {
    hasUI: true,
    mode: "rpc",
    sessionId: "bash-review-rpc",
    ui: {
      confirm(title: string, body: string) {
        prompts.push([title, body]);
        return Promise.resolve(false);
      },
    },
  });

  assert.deepEqual(result, {
    result: { block: true, reason: "User denied bash command." },
    delegated: false,
  });
  assert.deepEqual(prompts, [
    [
      "Allow bash command?",
      `Tool call: "bash"\n\npi wants to run this shell command.\n\n${command}`,
    ],
  ]);
  const record = fixture.readAuditRecords().at(-1);
  assert.equal(record.command, command);
  assert.equal(record.decision, "deny");
});

test("Rust blocks the whole Bash call when a subcommand is denied before YOLO", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.bash]\nallow = [{}]\ndeny = [{ command = '^printf second$' }]\n",
  );
  const command = "printf first | printf second";
  const reason =
    'Blocked bash command: subcommand "printf second" matches a configured deny rule.';

  assert.deepEqual(await fixture.bash(command), {
    result: { block: true, reason },
    delegated: false,
  });
  const records = fixture.readAuditRecords();
  assert.ok(
    records.some(
      (entry) =>
        entry.subcommand === "printf second" &&
        entry.decision === "deny" &&
        entry.span?.start === 15 &&
        entry.span?.end === command.length,
    ),
  );
  assert.equal(records.at(-1)?.command, command);
  assert.equal(records.at(-1)?.decision, "deny_pattern");
  assert.equal(records.at(-1)?.reason, reason);
});

test("Rust settles a raw Bash deny before parsing unsupported syntax", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.bash]\ndeny = [{ command = '^for ' }]\n",
  );

  assert.deepEqual(await fixture.bash("for x in a; do printf x; done"), {
    result: {
      block: true,
      reason: "Blocked bash command: arguments match a configured deny rule.",
    },
    delegated: false,
  });
  assert.equal(fixture.readAuditRecords()[0]?.source, "user");
});

test("Rust allows Bash when every parsed subcommand is allowed", async (t) => {
  const fixture = createExportFixture(t);
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.bash]\nallow = [{ command = '^printf (first|second)$' }]\n",
  );

  assert.deepEqual(await fixture.bash("printf first | printf second"), {
    result: undefined,
    delegated: false,
  });
  assert.equal(fixture.readAuditRecords().at(-1)?.decision, "allow_pattern");
});

test("Rust never allows unparsed Bash syntax headlessly based on a broad allow or YOLO", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.bash]\nallow = [{}]\n",
  );

  assert.deepEqual(await fixture.bash("for x in a; do printf x; done"), {
    result: {
      block: true,
      reason:
        "Blocked bash command: command requires explicit interactive permission or an allow rule.",
    },
    delegated: false,
  });
  const records = fixture.readAuditRecords();
  assert.equal(records.at(-1)?.decision, "deny_no_ui");
  assert.match(records.at(-2)?.reason, /unsupported syntax/);
});

test("Rust blocks an inapplicable edit before starting the worker, applying allow rules, or YOLO", async (t) => {
  let policyJobs = 0;
  const fixture = createExportFixture(t, {
    yolo: true,
    async evaluatePolicy() {
      policyJobs++;
      assert.fail("a failed edit preflight must not start policy evaluation");
    },
  });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\nallow = [{}]\n",
  );
  const file = join(fixture.root, "project", "nested", "existing.txt");
  writeFileSync(file, "original\n");
  const path = realpathSync(file);

  const edits = [{ oldText: "missing text", newText: "replacement" }];
  const diagnostic = await dryRunEdit(path, edits);
  assert.equal(typeof diagnostic, "string");
  const edit = await fixture.editPath("existing.txt", edits);

  assert.equal(policyJobs, 0);
  assert.equal(edit.delegated, false);
  assert.equal(edit.path, path);
  assert.ok(edit.result && typeof edit.result === "object");
  assert.ok("block" in edit.result && "reason" in edit.result);
  assert.equal(edit.result.block, true);
  assert.equal(edit.result.reason, diagnostic);
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "edit");
  assert.equal(audit.decision, "deny_preflight");
  assert.equal(audit.path, path);
  assert.equal(audit.reason, edit.result.reason);
  assert.equal(readFileSync(file, "utf8"), "original\n");
});

test("the worker leaves containment, ignore checks, and approval prompts to Rust", async (t) => {
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  const reviews: unknown[] = [];
  const fixture = createExportFixture(t, {
    evaluatePolicy: async ({ signal, ...request }) => ({
      outcomes: await evaluatePolicyBatch(request, {
        timeoutMs: 5_000,
        signal,
      }),
    }),
    async presentPermissionReview(review) {
      reviews.push(review);
      return { decision: "deny" };
    },
  });
  const cwd = join(fixture.root, "project", "nested");
  const inside = join(cwd, "inside.txt");
  const outside = join(fixture.root, "outside.txt");
  writeFileSync(inside, "unchanged\n");
  writeFileSync(outside, "unchanged\n");
  const context = { mode: "tui", hasUI: true };
  assert.equal(
    (await fixture.readPath("inside.txt", undefined, context)).result,
    undefined,
  );
  assert.equal(reviews.length, 0, "contained reads do not prompt");
  const external = await fixture.readPath(
    "../../outside.txt",
    undefined,
    context,
  );
  assert.deepEqual(external.result, {
    block: true,
    reason: "User denied external read path.",
  });
  assert.equal(external.path, realpathSync(outside));
  assert.equal(reviews.length, 1);
  for (const path of ["inside.txt", "../../outside.txt"]) {
    const write = await fixture.writePath(path, "unchanged\n", context);
    assert.deepEqual(write.result, {
      block: true,
      reason: "User denied write.",
    });
    assert.equal(write.delegated, false);
  }
  assert.equal(
    reviews.length,
    3,
    "unmatched local and external writes both prompt",
  );
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\nallow = [{}]\n",
  );
  assert.equal(
    (await fixture.writePath("inside.txt", "unchanged\n", context)).result,
    undefined,
  );
  assert.equal(reviews.length, 3, "a matching write allow does not prompt");
  const ignore = join(cwd, ".aiignore");
  writeFileSync(ignore, "inside.txt\n");
  const ignored = await fixture.writePath("inside.txt", "unchanged\n", context);
  assert.deepEqual(ignored.result, {
    block: true,
    reason: `Blocked write: inside.txt is matched by ${realpathSync(ignore)}.`,
  });
  assert.equal(reviews.length, 3, "ignore denial is not an approval prompt");
  assert.equal(readFileSync(inside, "utf8"), "unchanged\n");
  assert.equal(readFileSync(outside, "utf8"), "unchanged\n");
});

test("Rust reviews a valid edit with Pi's diff without writing the file", async (t) => {
  let review: unknown;
  const fixture = createExportFixture(t, {
    diffPreview: {
      generate: (before, after, contextLines) =>
        generateDiffString(before, after, contextLines).diff,
      render: (diff) => diff,
    },
    presentPermissionReview(request) {
      review = request;
      return Promise.resolve({ allowed: false, decision: "deny" });
    },
  });
  const file = join(fixture.root, "project", "nested", "existing.txt");
  writeFileSync(file, "before\n");
  const path = realpathSync(file);
  const edits = [{ oldText: "before", newText: "after" }];
  const edit = await fixture.editPath("existing.txt", edits, {
    hasUI: true,
    mode: "tui",
  });

  assert.deepEqual(edit, {
    result: { block: true, reason: "User denied edit." },
    delegated: false,
    path,
  });
  const expectedDiff = generateDiffString("before\n", "after\n", 3).diff;
  assert.ok(review && typeof review === "object" && "previewText" in review);
  assert.ok("title" in review);
  assert.equal(review.title, "Allow edit to existing.txt?");
  assert.equal("stickyHeader" in review, false);
  assert.equal(review.previewText, expectedDiff);
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "edit");
  assert.equal(audit.decision, "deny");
  assert.equal(readFileSync(file, "utf8"), "before\n");
});

test("Rust shows the canonical absolute edit target outside the current directory", async (t) => {
  let review: unknown;
  const fixture = createExportFixture(t, {
    diffPreview: {
      generate: (before, after, contextLines) =>
        generateDiffString(before, after, contextLines).diff,
      render: (diff) => diff,
    },
    presentPermissionReview(request) {
      review = request;
      return Promise.resolve({ allowed: false, decision: "deny" });
    },
  });
  const file = join(fixture.root, "project", "outside.txt");
  writeFileSync(file, "before\n");
  const edit = await fixture.editPath(
    "../outside.txt",
    [{ oldText: "before", newText: "after" }],
    { hasUI: true, mode: "tui" },
  );

  assert.equal(edit.delegated, false);
  assert.ok(review && typeof review === "object" && "title" in review);
  assert.equal(review.title, `Allow edit to ${realpathSync(file)}?`);
  assert.equal("stickyHeader" in review, false);
});

for (const policy of ["allow", "deny"]) {
  test(`Rust settles a valid edit using the write ${policy} rule`, async (t) => {
    const fixture = createExportFixture(t, { yolo: policy === "deny" });
    writeFileSync(
      join(fixture.root, "permissions.toml"),
      `[permissions.write]\n${policy} = [{ path = 'existing[.]txt$' }]\n`,
    );
    const file = join(fixture.root, "project", "nested", "existing.txt");
    writeFileSync(file, "before\n");
    const path = realpathSync(file);
    const edit = await fixture.editPath("existing.txt", [
      { oldText: "before", newText: "after" },
    ]);

    assert.deepEqual(edit, {
      result:
        policy === "allow"
          ? undefined
          : {
              block: true,
              reason: "Blocked edit: arguments match a configured deny rule.",
            },
      delegated: false,
      path,
    });
    const audit = fixture.readAudit();
    assert.equal(audit.tool, "edit");
    assert.equal(audit.decision, `${policy}_pattern`);
  });
}

test("Rust enforces a configured write content deny before YOLO for a new file", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    '[permissions.write]\nallow = [{}]\ndeny = [{ content = "^private fixture$" }]\n',
  );
  const path = join(
    realpathSync(join(fixture.root, "project", "nested")),
    "new.txt",
  );

  const write = await fixture.writePath("new.txt", "private fixture");

  assert.deepEqual(write, {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "write");
  assert.equal(audit.decision, "deny_pattern");
  assert.equal(audit.path, path);
});

test("Rust presents a no-change write review with its preview and call reason", async (t) => {
  let captured: unknown;
  const fixture = createExportFixture(t, {
    presentPermissionReview(request) {
      captured = request;
      return Promise.resolve({ allowed: false, decision: "deny" });
    },
  });
  const cwd = join(fixture.root, "project", "nested");
  const file = join(cwd, "existing.txt");
  writeFileSync(file, "same content\n");
  const canonical = realpathSync(file);

  const write = await fixture.writePath(
    "existing.txt",
    "same content\n",
    { hasUI: true, mode: "tui" },
    "  reapply the fixture  ",
  );

  assert.deepEqual(write, {
    result: { block: true, reason: "User denied write." },
    delegated: false,
    path: canonical,
  });
  const preview = `Path: ${canonical}\n\nNo content changes detected.`;
  assert.deepEqual(captured, {
    toolCallId: "write",
    title: `Allow write to ${canonical}?`,
    stickyHeader: "Path: existing.txt",
    body: `Reason: reapply the fixture\n\n${preview}`,
    previewText: preview,
  });
  assert.equal(fixture.readAudit().decision, "deny");
});

test("Rust presents a write diff for changed content and audits the decision", async (t) => {
  let review: unknown;
  const fixture = createExportFixture(t, {
    diffPreview: {
      generate: (before, after, contextLines) =>
        generateDiffString(before, after, contextLines).diff,
      render: (diff) => diff,
    },
    presentPermissionReview(request) {
      review = request;
      return Promise.resolve({ allowed: true, decision: "allow_once" });
    },
  });
  const file = join(fixture.root, "project", "nested", "existing.txt");
  writeFileSync(file, "before\n");
  const canonical = realpathSync(file);
  const write = await fixture.writePath("existing.txt", "after\n", {
    hasUI: true,
    mode: "tui",
  });

  assert.deepEqual(write, {
    result: undefined,
    delegated: false,
    path: canonical,
  });
  assert.ok(review && typeof review === "object" && "previewText" in review);
  const { diff } = generateDiffString("before\n", "after\n", 3);
  assert.equal(review.previewText, `Path: ${canonical}\n\n${diff}`);
  assert.equal(fixture.readAudit().decision, "allow_once");
});

test("Rust presents a complete write diff longer than 1000 lines", async (t) => {
  let review: unknown;
  const fixture = createExportFixture(t, {
    diffPreview: {
      generate: (before, after, contextLines) =>
        generateDiffString(before, after, contextLines).diff,
      render: (diff) => diff,
    },
    presentPermissionReview(request) {
      review = request;
      return Promise.resolve({ allowed: false, decision: "deny" });
    },
  });
  const content = Array.from(
    { length: 1002 },
    (_, line) => `fixture line ${line}`,
  ).join("\n");
  const { diff } = generateDiffString("", content, 3);
  assert.ok(diff.split("\n").length > 1000);
  const write = await fixture.writePath("large.txt", content, {
    hasUI: true,
    mode: "tui",
  });

  assert.equal(write.delegated, false);
  assert.deepEqual(write.result, { block: true, reason: "User denied write." });
  assert.ok(review && typeof review === "object" && "previewText" in review);
  assert.equal(review.previewText, `Path: ${write.path}\n\n${diff}`);
  assert.equal(fixture.readAudit().decision, "deny");
});

for (const metadata of ["1e9999", "1900-02-29"]) {
  test(`Legacy TOML metadata ${metadata} keeps the deny behind the explicit native fallback`, async (t) => {
    const fixture = createExportFixture(t, { yolo: true, trustProject: true });
    const project = join(fixture.root, "project");
    mkdirSync(join(project, ".jj"));
    mkdirSync(join(project, ".pi"));
    const source = `metadata = ${metadata}\n[permissions.read]\ndeny = [{ path = 'fixture[.]txt$' }]\n`;
    writeFileSync(join(project, ".pi", "permissions.toml"), source);
    writeFileSync(
      join(fixture.root, "permissions.toml"),
      "[permissions.read]\nallow = [{}]\n",
    );
    writeFileSync(join(project, "nested", "fixture.txt"), "fixture\n");

    const legacy = parsePermissionsTypescript(source);
    assert.equal(
      permissionDecision(legacy.read, { path: "/fixture.txt" }),
      "deny",
    );
    assert.deepEqual(parsePermissions(source), legacy);
    const fallback = resolveScopedPermissionDecision({
      cwd: join(project, "nested"),
      toolName: "read",
      input: { path: join(project, "nested", "fixture.txt") },
      userPermissionsPath: join(fixture.root, "permissions.toml"),
      configDirName: ".pi",
      trustResolver: () => ({ path: project, decision: true }),
    });
    assert.equal(fallback.decision, "deny");
    assert.equal(fallback.source, "project");
    const read = await fixture.readPath("fixture.txt");
    assert.equal(read.delegated, true);
    assert.deepEqual(read.result, {
      block: true,
      reason: "delegated to TypeScript",
    });
  });
}

test("Native-first TOML policy preserves a deny when legacy metadata validation rejects", () => {
  const source =
    "metadata = 9007199254740992\n[permissions.read]\ndeny = [{ path = 'fixture[.]txt$' }]\n";
  assert.throws(() => parsePermissionsTypescript(source));
  assert.equal(
    permissionDecision(parsePermissions(source).read, { path: "/fixture.txt" }),
    "deny",
  );
});

test("Rust settles an export deny before an unreachable mixed-field allow", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\ndeny = [{ path = 'export[.]json$' }]\nallow = [{ path = '(?=export[.]json$)', content = '.+' }]\n",
  );

  assert.deepEqual(await fixture.exportContext(), {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test("Rust settles an export deny when a later catch-all makes field order irrelevant", async (t) => {
  const fixture = createExportFixture(t, { compatibility: false, yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\ndeny = [{ path = '(?=export[.]json$)', content = '.+' }, {}]\nallow = [{}]\n",
  );

  assert.deepEqual(await fixture.exportContext(), {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test("Rust settles an export when both regex paths match a path-specific deny", async (t) => {
  const fixture = createExportFixture(t, { compatibility: false, yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\ndeny = [{ path = '(?=export[.]json$)', content = '.+' }, { path = 'export[.]json$' }]\nallow = [{}]\n",
  );

  assert.deepEqual(await fixture.exportContext(), {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test("Rust keeps export policy delegation when neither regex path finds a deny", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\ndeny = [{ path = '(?=export[.]json$)', content = '.+' }]\n",
  );

  assert.deepEqual((await fixture.exportContext()).result, {
    block: true,
    reason: "delegated to TypeScript",
  });
});

test("Rust retains delegation when regex field order can change the permission decision", async (t) => {
  const tool = "mcp__fixture__lookup";
  const fixture = createExportFixture(t, { registeredTools: [tool] });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    `[permissions.${tool}]\ndeny = [{ query = '(?=.)', missing = '.' }, { query = '^\\d$' }]\nallow = [{}]\n`,
  );

  // If the missing field is checked first, Rust skips the first rule and
  // denies on the second: Rust's digit class includes Arabic-Indic digits.
  // If the lookahead is checked first, ECMAScript's ASCII digit class allows.
  assert.deepEqual(await fixture.callTool(tool, { query: "١" }), {
    result: { block: true, reason: "delegated to TypeScript" },
    delegated: true,
  });
});

test("Rust blocks a subagent context export denied by the write policy even in YOLO mode", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\ndeny = [{}]\n",
  );

  const exported = await fixture.exportContext();

  assert.deepEqual(exported, {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "deny_pattern");
  assert.equal(audit.tool, "write");
});

test("Rust allows a subagent context export when trusted project policy allows it before the user deny", async (t) => {
  const fixture = createExportFixture(t, { trustProject: true });
  const project = join(fixture.root, "project");
  mkdirSync(join(project, ".jj"));
  mkdirSync(join(project, ".pi"));
  writeFileSync(
    join(project, ".pi", "permissions.toml"),
    "[permissions.write]\nallow = [{ path = 'export[.]json$' }]\n",
  );
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\ndeny = [{}]\n",
  );

  const exported = await fixture.exportContext();

  assert.deepEqual(exported, {
    result: undefined,
    delegated: false,
    path: fixture.expectedPath,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "allow_pattern");
  assert.equal(audit.tool, "write");
  assert.equal(audit.path, fixture.expectedPath);
});

test("Rust denies a headless subagent context export when no write rule matches", async (t) => {
  const fixture = createExportFixture(t);
  const reason =
    "Blocked write: file edits require explicit interactive permission or an allow rule.";

  const exported = await fixture.exportContext();

  assert.deepEqual(exported, {
    result: { block: true, reason },
    delegated: false,
    path: fixture.expectedPath,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "deny_no_ui");
  assert.equal(audit.path, fixture.expectedPath);
  assert.equal(audit.reason, reason);
});

test("Rust preserves YOLO allows for headless subagent context exports with no matching write rule", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });

  const exported = await fixture.exportContext();

  assert.deepEqual(exported, {
    result: undefined,
    delegated: false,
    path: fixture.expectedPath,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "allow_pattern");
  assert.equal(audit.path, fixture.expectedPath);
});

test("Rust blocks a subagent context export whose destination parent cannot be resolved", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });

  const exported = await fixture.exportContext("@missing/export.json");

  assert.equal(exported.delegated, false);
  assert.equal(exported.path, "@missing/export.json");
  assert.ok(
    exported.result &&
      typeof exported.result === "object" &&
      "reason" in exported.result,
  );
  assert.match(String(exported.result.reason), /^Blocked write: .*ENOENT/);
  assert.deepEqual(exported.result, {
    block: true,
    reason: exported.result.reason,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "deny_path_resolution");
  assert.equal(audit.reason, exported.result.reason);
  assert.equal(audit.path, undefined);
});

test("Rust presents and settles a worker-backed export review through Pi's RPC confirmation", async (t) => {
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  const fixture = createExportFixture(t, {
    evaluatePolicy: async ({ signal, ...request }) => ({
      outcomes: await evaluatePolicyBatch(request, {
        timeoutMs: 5_000,
        signal,
      }),
    }),
  });
  const confirmations: Array<{ title: string; body: string }> = [];

  const exported = await fixture.exportContext("@export.json", {
    hasUI: true,
    mode: "rpc",
    sessionManager: { getSessionId: () => "export-rpc" },
    ui: {
      async confirm(title: string, body: string) {
        confirmations.push({ title, body });
        return true;
      },
    },
  });

  assert.deepEqual(exported, {
    result: undefined,
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.deepEqual(confirmations, [
    {
      title: "Export subagent result?",
      body: [
        'Tool call: "export"',
        "",
        "Path: export.json",
        "",
        "Export full versioned child context to a local file.",
        "",
        "Child ID: child-1",
        `Target: ${fixture.expectedPath}`,
        "Overwrite: false",
      ].join("\n"),
    },
  ]);
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "allow_once");
  assert.equal(audit.path, fixture.expectedPath);
});

test(
  "aborting an RPC export releases the native queue and rejects late approval",
  { timeout: 3000 },
  async (t) => {
    const fixture = createExportFixture(t);
    const parent = new AbortController();
    let announceDialog: ((signal: AbortSignal) => void) | undefined;
    const dialog = new Promise<AbortSignal>((resolve) => {
      announceDialog = resolve;
    });
    let lateApproval: ((approved: boolean) => void) | undefined;
    const response = new Promise<boolean>((resolve) => {
      lateApproval = resolve;
    });
    const context = {
      hasUI: true,
      mode: "rpc",
      sessionManager: { getSessionId: () => "export-rpc-abort" },
    };
    const exported = fixture.exportContext("@export.json", {
      ...context,
      signal: parent.signal,
      ui: {
        confirm(
          _title: string,
          _body: string,
          options: { signal: AbortSignal },
        ) {
          announceDialog?.(options.signal);
          return response;
        },
      },
    });
    const shown = await Promise.race([
      dialog.then((signal) => ({ kind: "shown" as const, signal })),
      exported.then((outcome) => ({ kind: "settled" as const, outcome })),
    ]);
    assert.equal(shown.kind, "shown");
    parent.abort();

    assert.deepEqual(await exported, {
      result: {
        block: true,
        reason: "Permission review for write was cancelled.",
      },
      delegated: false,
      path: fixture.expectedPath,
    });
    assert.equal(shown.signal.aborted, true);
    const audit = fixture.readAudit();
    assert.equal(audit.decision, "cancel");
    assert.equal(audit.reason, "parent_signal_aborted");

    const next = await fixture.exportContext("@next.json", {
      ...context,
      ui: { confirm: async () => true },
    });
    assert.equal(next.result, undefined);
    assert.equal(next.delegated, false);
    lateApproval?.(true);
  },
);

test("Rust audits different causes for an already-aborted signal and a presenter cancellation", async (t) => {
  let presentations = 0;
  const fixture = createExportFixture(t, {
    async presentPermissionReview() {
      presentations++;
      return { decision: "cancel" };
    },
  });
  const context = { mode: "tui", hasUI: true, sessionId: "cancellation-cause" };
  const controller = new AbortController();
  controller.abort("private fixture reason");
  const aborted = await fixture.bash("printf aborted", {
    ...context,
    signal: controller.signal,
  });
  assert.deepEqual(aborted.result, {
    block: true,
    reason: "Permission review for bash was cancelled.",
  });
  assert.equal(presentations, 0);

  const cancelled = await fixture.bash("printf cancelled", context);
  assert.deepEqual(cancelled.result, aborted.result);
  assert.equal(presentations, 1);
  const records: { decision: string; reason?: string }[] =
    fixture.readAuditRecords();
  assert.deepEqual(
    records
      .filter((record) => record.decision === "cancel")
      .map((record) => record.reason),
    ["parent_signal_aborted", "presenter_cancelled"],
  );
});

test("Rust prepares a TUI write review for the canonical export and binds the denial steering", async (t) => {
  let review: unknown;
  const fixture = createExportFixture(t, {
    presentPermissionReview: async (request) => {
      review = request;
      return {
        allowed: false,
        decision: "deny",
        steering: "Use a different target",
      };
    },
  });

  const exported = await fixture.exportContext("@export.json", {
    hasUI: true,
    mode: "tui",
  });

  assert.deepEqual(exported, {
    result: {
      block: true,
      reason: "User denied write. (reason: Use a different target)",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.deepEqual(review, {
    toolCallId: "export",
    title: "Export subagent result?",
    stickyHeader: "Path: export.json",
    body: [
      "Export full versioned child context to a local file.",
      "",
      "Child ID: child-1",
      `Target: ${fixture.expectedPath}`,
      "Overwrite: false",
    ].join("\n"),
  });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "deny");
  assert.equal(audit.path, fixture.expectedPath);
  assert.equal(audit.steering, "Use a different target");
});

test("Rust denies a headless export when the write policy cannot be read, even in YOLO mode", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const policy = join(fixture.root, "permissions.toml");
  mkdirSync(policy);

  const exported = await fixture.exportContext();

  assert.equal(exported.delegated, false);
  assert.equal(exported.path, fixture.expectedPath);
  assert.ok(
    exported.result &&
      typeof exported.result === "object" &&
      "reason" in exported.result,
  );
  const reason = String(exported.result.reason);
  assert.match(
    reason,
    /^Blocked tool call: User permission policy could not be read: .*EISDIR/,
  );
  assert.ok(reason.endsWith(`\n\nPath: ${policy}`));
  assert.deepEqual(exported.result, { block: true, reason });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "deny_policy_error");
  assert.equal(audit.tool, "permissions");
  assert.equal(audit.reason, reason);
  assert.equal(audit.path, undefined);
});

test("an export worker timeout cannot fall through to a prompt, an allow rule, or YOLO", async (t) => {
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  const fixture = createExportFixture(t, {
    yolo: true,
    async evaluatePolicy({ signal, ...request }) {
      assert.equal(request.tool, "write");
      assert.deepEqual(request.inputs, [{ path: fixture.expectedPath }]);
      return {
        outcomes: await evaluatePolicyBatch(request, { timeoutMs: 1, signal }),
      };
    },
    presentPermissionReview() {
      assert.fail("an interrupted export policy check must not prompt");
    },
  });
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\nallow = [{}]\n",
  );
  assert.deepEqual(
    await fixture.exportContext("@export.json", { hasUI: true, mode: "tui" }),
    {
      result: {
        block: true,
        reason: "Could not complete permission policy evaluation.",
      },
      delegated: false,
      path: fixture.expectedPath,
    },
  );
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "write");
  assert.equal(audit.decision, "deny_policy_worker");
  assert.equal(audit.reason, "timeout");
  assert.equal(existsSync(fixture.expectedPath), false);
});

test("Rust presents an unreadable export policy warning in RPC before applying YOLO", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const policy = join(fixture.root, "permissions.toml");
  mkdirSync(policy);
  let warning: { title: string; body: string } | undefined;

  const exported = await fixture.exportContext("@export.json", {
    hasUI: true,
    mode: "rpc",
    sessionManager: { getSessionId: () => "export-policy-warning" },
    ui: {
      async confirm(title: string, body: string) {
        warning = { title, body };
        return false;
      },
    },
  });

  const reason =
    "Tool call blocked because the permission policy could not be read.";
  assert.deepEqual(exported, {
    result: { block: true, reason },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.equal(warning?.title, "Permission policy warning");
  assert.match(
    warning.body,
    /^Tool call: "export"\n\nUser permission policy could not be read: .*EISDIR/,
  );
  assert.ok(warning.body.endsWith(`\n\nPath: ${policy}`));
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "deny_policy_error");
  assert.equal(audit.tool, "permissions");
  assert.equal(audit.path, policy);
  assert.equal(audit.reason, reason);
});

test("Rust allows a TUI export once after the user accepts an unreadable policy warning", async (t) => {
  let warning: unknown;
  const fixture = createExportFixture(t, {
    presentPermissionReview: async (request) => {
      warning = request;
      return { allowed: true, decision: "allow_once" };
    },
  });
  const policy = join(fixture.root, "permissions.toml");
  mkdirSync(policy);

  const exported = await fixture.exportContext("@export.json", {
    hasUI: true,
    mode: "tui",
  });

  assert.deepEqual(exported, {
    result: undefined,
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.ok(
    warning &&
      typeof warning === "object" &&
      "body" in warning &&
      typeof warning.body === "string",
  );
  assert.match(
    warning.body,
    /^User permission policy could not be read: .*EISDIR/,
  );
  assert.ok(warning.body.endsWith(`\n\nPath: ${policy}`));
  assert.deepEqual(warning, {
    title: "Permission policy warning",
    body: warning.body,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "allow_once_policy_warning");
  assert.equal(audit.tool, "permissions");
  assert.equal(audit.path, policy);
});

test("Rust preserves ECMAScript-only export regex denies before a matching allow", async (t) => {
  const fixture = createExportFixture(t);
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    [
      "[permissions.write]",
      "deny = [{ path = '(?<=.)export[.]json$' }]",
      "allow = [{}]",
      "",
    ].join("\n"),
  );

  const exported = await fixture.exportContext();

  assert.deepEqual(exported, {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test("Rust reports an invalid export regex rather than dropping the deny or falling through to YOLO", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const policy = join(fixture.root, "permissions.toml");
  writeFileSync(
    policy,
    "[permissions.write]\ndeny = [{ path = '[' }]\nallow = [{}]\n",
  );

  const exported = await fixture.exportContext();

  assert.equal(exported.delegated, false);
  assert.equal(exported.path, fixture.expectedPath);
  assert.ok(
    exported.result &&
      typeof exported.result === "object" &&
      "reason" in exported.result,
  );
  const reason = String(exported.result.reason);
  assert.match(
    reason,
    /^Blocked tool call: User permission policy could not be read: Invalid regular expression:/,
  );
  assert.ok(reason.endsWith(`\n\nPath: ${policy}`));
  assert.deepEqual(exported.result, { block: true, reason });
  assert.equal(fixture.readAudit().decision, "deny_policy_error");
});

test("Rust preserves the legacy normalization of prototype-setter keys in export rules", async (t) => {
  const fixture = createExportFixture(t);
  const source =
    "[permissions.write]\ndeny = [{ '__proto__' = '^never$' }]\nallow = [{}]\n";
  writeFileSync(join(fixture.root, "permissions.toml"), source);
  const legacy = permissionDecision(parsePermissions(source).write, {
    path: fixture.expectedPath,
  });
  assert.equal(legacy, "deny");

  const exported = await fixture.exportContext();

  assert.deepEqual(exported, {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test("Rust stops on a malformed project write rule list instead of allowing the export under user policy", async (t) => {
  const fixture = createExportFixture(t, { trustProject: true, yolo: true });
  const project = join(fixture.root, "project");
  mkdirSync(join(project, ".jj"));
  mkdirSync(join(project, ".pi"));
  const policy = join(project, ".pi", "permissions.toml");
  const malformed = "[permissions.write]\nallow = '*'\n";
  writeFileSync(policy, malformed);
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.write]\nallow = [{}]\n",
  );
  assert.throws(
    () => parsePermissions(malformed),
    /permissions\.write\.allow must be an array/,
  );

  const exported = await fixture.exportContext();

  const reason = `Blocked tool call: Project permission policy could not be read: permissions.write.allow must be an array\n\nPath: ${realpathSync(policy)}`;
  assert.deepEqual(exported, {
    result: { block: true, reason },
    delegated: false,
    path: fixture.expectedPath,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.decision, "deny_policy_error");
  assert.equal(audit.reason, reason);
});

test("Rust keeps legacy ECMAScript field lookup when a path rule requires that engine", async (t) => {
  const fixture = createExportFixture(t);
  const source = [
    "[permissions.write]",
    "deny = [{ path = '(?<=.)unrelated[.]json$' }, { constructor = '^undefined$' }]",
    "allow = [{}]",
    "",
  ].join("\n");
  writeFileSync(join(fixture.root, "permissions.toml"), source);
  assert.equal(
    permissionDecision(parsePermissions(source).write, {
      path: fixture.expectedPath,
    }),
    "deny",
  );

  const exported = await fixture.exportContext();

  assert.deepEqual(exported, {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test("Rust diagnoses malformed export policy values the legacy reader also rejects", async (t) => {
  const cases = [
    {
      source: "[permissions.write]\ndeny = [{ path = 42 }]\n",
      diagnostic: "permissions.write.deny[0] must contain string patterns",
    },
    {
      source: "[permissions.write]\ndeny = [false]\n",
      diagnostic: "permissions.write.deny[0] must be a table",
    },
    {
      source: "[permissions]\nwrite = 42\n",
      diagnostic: "permissions.write must be a table",
    },
  ];
  for (const { source, diagnostic } of cases) {
    await t.test(diagnostic, async (child) => {
      const fixture = createExportFixture(child, { yolo: true });
      const policy = join(fixture.root, "permissions.toml");
      writeFileSync(policy, source);
      assert.throws(() => parsePermissions(source), { message: diagnostic });

      const exported = await fixture.exportContext();

      assert.deepEqual(exported, {
        result: {
          block: true,
          reason: `Blocked tool call: User permission policy could not be read: ${diagnostic}\n\nPath: ${policy}`,
        },
        delegated: false,
        path: fixture.expectedPath,
      });
      assert.equal(fixture.readAudit().decision, "deny_policy_error");
    });
  }
});

test("Rust preserves a date-valued legacy deny rule that decodes as an empty table", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const source = "[permissions.write]\ndeny = [2026-12-09]\nallow = [{}]\n";
  writeFileSync(join(fixture.root, "permissions.toml"), source);
  const legacy = parsePermissions(source).write;
  assert.deepEqual(legacy.deny, [{}]);
  assert.equal(
    permissionDecision(legacy, { path: fixture.expectedPath }),
    "deny",
  );

  const exported = await fixture.exportContext();

  assert.deepEqual(exported, {
    result: {
      block: true,
      reason: "Blocked write: arguments match a configured deny rule.",
    },
    delegated: false,
    path: fixture.expectedPath,
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test("Rust blocks a read whose path cannot be resolved before legacy authorization", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });

  const read = await fixture.readPath("missing.txt");

  assert.equal(read.delegated, false);
  assert.equal(read.path, "missing.txt");
  assert.ok(
    read.result && typeof read.result === "object" && "reason" in read.result,
  );
  const reason = String(read.result.reason);
  assert.match(reason, /^Blocked read: .*ENOENT/);
  assert.deepEqual(read.result, { block: true, reason });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "deny_path_resolution");
  assert.equal(audit.reason, reason);
  assert.equal(audit.path, undefined);
});

test("Rust enforces a configured deny on a resolved in-project read using all rule fields", async (t) => {
  const fixture = createExportFixture(t);
  const file = join(fixture.root, "project", "nested", "internal.txt");
  writeFileSync(file, "fixture");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    '[permissions.read]\nallow = [{}]\ndeny = [{ path = "internal[.]txt$", reason = "^review$" }]\n',
  );

  const read = await fixture.readPath("internal.txt", "review");

  const reason = "Blocked read: arguments match a configured deny rule.";
  assert.deepEqual(read, {
    result: { block: true, reason },
    delegated: false,
    path: realpathSync(file),
  });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "deny_pattern");
  assert.equal(audit.path, read.path);
  assert.equal(audit.reason, reason);
});

test("Rust blocks an ignored read even when the regress worker says allow", async (t) => {
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  const fixture = createExportFixture(t, {
    evaluatePolicy: async ({ signal, ...request }) => ({
      outcomes: await evaluatePolicyBatch(request, {
        timeoutMs: 5_000,
        signal,
      }),
    }),
  });
  const cwd = join(fixture.root, "project", "nested");
  const file = join(cwd, "internal.txt");
  const ignore = join(cwd, ".aiignore");
  writeFileSync(file, "fixture");
  writeFileSync(ignore, "internal.txt\n");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.read]\nallow = [{}]\n",
  );

  const read = await fixture.readPath("internal.txt");

  const reason = `Blocked read: internal.txt is matched by ${realpathSync(ignore)}.`;
  assert.deepEqual(read, {
    result: { block: true, reason },
    delegated: false,
    path: realpathSync(file),
  });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "deny_aiignore");
  assert.equal(audit.path, read.path);
  assert.equal(audit.reason, reason);
});

test("a read-family policy timeout blocks before local containment or YOLO", async (t) => {
  const { evaluatePolicyBatch } = await import("./permission-match-worker.ts");
  const fixture = createExportFixture(t, {
    yolo: true,
    evaluatePolicy: async ({ signal, ...request }) => ({
      outcomes: await evaluatePolicyBatch(request, { timeoutMs: 1, signal }),
    }),
  });
  const target = join(fixture.root, "project", "nested", "internal.txt");
  writeFileSync(target, "fixture");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.read]\nallow = [{}]\n",
  );
  assert.deepEqual(
    await fixture.readPath("internal.txt", undefined, {}, "grep"),
    {
      result: {
        block: true,
        reason: "Could not complete permission policy evaluation.",
      },
      delegated: false,
      path: realpathSync(target),
    },
  );
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "grep");
  assert.equal(audit.decision, "deny_policy_worker");
  assert.equal(audit.reason, "timeout");
  assert.equal(audit.path, realpathSync(target));
});

test("Rust reports an unreadable read policy before an ignored-path denial", async (t) => {
  const fixture = createExportFixture(t, { trustProject: true, yolo: true });
  const cwd = join(fixture.root, "project", "nested");
  const file = join(cwd, "internal.txt");
  const config = join(cwd, ".pi");
  const policy = join(config, "permissions.toml");
  writeFileSync(file, "fixture");
  writeFileSync(join(cwd, ".aiignore"), "internal.txt\n");
  mkdirSync(config);
  writeFileSync(policy, "[permissions.read]\ndeny = true\n");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.read]\nallow = [{}]\n",
  );

  const read = await fixture.readPath("internal.txt");

  const reason = `Blocked tool call: Project permission policy could not be read: permissions.read.deny must be an array\n\nPath: ${realpathSync(policy)}`;
  assert.deepEqual(read, {
    result: { block: true, reason },
    delegated: false,
    path: realpathSync(file),
  });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "permissions");
  assert.equal(audit.decision, "deny_policy_error");
  assert.equal(audit.reason, reason);
});

test("Rust blocks a headless read with an invalid ignore file before applying a configured allow", async (t) => {
  const fixture = createExportFixture(t);
  const cwd = join(fixture.root, "project", "nested");
  const file = join(cwd, "internal.txt");
  writeFileSync(file, "fixture");
  writeFileSync(join(cwd, ".aiignore"), "[z-a]\n");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.read]\nallow = [{}]\n",
  );

  const read = await fixture.readPath("internal.txt");

  assert.equal(read.delegated, false);
  assert.equal(read.path, realpathSync(file));
  const audit = fixture.readAudit();
  assert.match(audit.reason, /^Blocked read: .*\.aiignore/);
  assert.deepEqual(read.result, { block: true, reason: audit.reason });
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "deny_policy_error");
  assert.equal(audit.path, read.path);
});

test("Rust preserves a read deny after the legacy loader drops a prototype-setter rule field", async (t) => {
  const fixture = createExportFixture(t);
  const file = join(fixture.root, "project", "nested", "internal.txt");
  writeFileSync(file, "fixture");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    '[permissions.read]\nallow = [{}]\ndeny = [{ __proto__ = "^never$" }]\n',
  );

  const read = await fixture.readPath("internal.txt");

  assert.deepEqual(read, {
    result: {
      block: true,
      reason: "Blocked read: arguments match a configured deny rule.",
    },
    delegated: false,
    path: realpathSync(file),
  });
});

test("Rust allows an external read under trusted project policy before a user deny", async (t) => {
  const fixture = createExportFixture(t, { trustProject: true });
  const cwd = join(fixture.root, "project", "nested");
  const file = join(fixture.root, "external.txt");
  writeFileSync(file, "fixture");
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(
    join(cwd, ".pi", "permissions.toml"),
    "[permissions.read]\nallow = [{}]\n",
  );
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.read]\ndeny = [{}]\n",
  );

  const read = await fixture.readPath(file);

  assert.deepEqual(read, {
    result: undefined,
    delegated: false,
    path: realpathSync(file),
  });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "allow_pattern");
  assert.equal(audit.path, read.path);
  assert.equal(audit.reason, "project");
});

test("Rust allows an ordinary headless read only while its canonical path stays in the project", async (t) => {
  const fixture = createExportFixture(t);
  const cwd = join(fixture.root, "project", "nested");
  const inside = join(cwd, "internal.txt");
  const outside = join(fixture.root, "external.txt");
  writeFileSync(inside, "fixture");
  writeFileSync(outside, "fixture");

  assert.deepEqual(await fixture.readPath("internal.txt"), {
    result: undefined,
    delegated: false,
    path: realpathSync(inside),
  });
  assert.throws(fixture.readAudit, { code: "ENOENT" });

  const reason =
    "Blocked read: accessing paths outside the project requires explicit interactive permission or an allow rule.";
  assert.deepEqual(await fixture.readPath(outside), {
    result: { block: true, reason },
    delegated: false,
    path: realpathSync(outside),
  });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "deny_no_ui");
  assert.equal(audit.path, realpathSync(outside));
  assert.equal(audit.reason, reason);
});

test("Rust attributes a headless external read allowed by YOLO mode", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const file = join(fixture.root, "external.txt");
  writeFileSync(file, "fixture");

  assert.deepEqual(await fixture.readPath(file), {
    result: undefined,
    delegated: false,
    path: realpathSync(file),
  });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "allow_pattern");
  assert.equal(audit.path, realpathSync(file));
  assert.equal(audit.reason, "yolo_mode");
});

test("Rust presents a read policy warning in RPC before considering the YOLO allow", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const file = join(fixture.root, "project", "nested", "internal.txt");
  const policy = join(fixture.root, "permissions.toml");
  writeFileSync(file, "fixture");
  mkdirSync(policy);
  let warning: { title: string; body: string } | undefined;

  const read = await fixture.readPath("internal.txt", undefined, {
    hasUI: true,
    mode: "rpc",
    sessionManager: { getSessionId: () => "read-policy-warning" },
    ui: {
      async confirm(title: string, body: string) {
        warning = { title, body };
        return false;
      },
    },
  });

  const reason =
    "Tool call blocked because the permission policy could not be read.";
  assert.deepEqual(read, {
    result: { block: true, reason },
    delegated: false,
    path: realpathSync(file),
  });
  assert.equal(warning?.title, "Permission policy warning");
  assert.match(
    warning.body,
    /^Tool call: "read"\n\nUser permission policy could not be read: .*EISDIR/,
  );
  assert.ok(warning.body.endsWith(`\n\nPath: ${policy}`));
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "permissions");
  assert.equal(audit.decision, "deny_policy_error");
  assert.equal(audit.path, policy);
  assert.equal(audit.reason, reason);
});

test("Rust requires one-time RPC confirmation for a read with a broken ignore file", async (t) => {
  const fixture = createExportFixture(t);
  const cwd = join(fixture.root, "project", "nested");
  const file = join(cwd, "internal.txt");
  writeFileSync(file, "fixture");
  writeFileSync(join(cwd, ".aiignore"), "[z-a]\n");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    "[permissions.read]\nallow = [{}]\n",
  );
  const warnings: string[] = [];

  const read = await fixture.readPath("internal.txt", undefined, {
    hasUI: true,
    mode: "rpc",
    sessionManager: { getSessionId: () => "read-path-warning" },
    ui: {
      async confirm(title: string, body: string) {
        warnings.push(title, body);
        return true;
      },
    },
  });

  assert.deepEqual(read, {
    result: undefined,
    delegated: false,
    path: realpathSync(file),
  });
  assert.equal(warnings.length, 2);
  assert.equal(warnings[0], "Permission file needs attention");
  assert.match(
    warnings[1],
    /^Tool call: "read"\n\n.*\.aiignore[^\n]*\n\nPath:/,
  );
  assert.ok(
    warnings[1].endsWith(
      "Allow this call once so the file can be fixed. This does not save a rule.",
    ),
  );
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "allow_once");
  assert.equal(audit.path, read.path);
});

test("Rust presents and audits a TUI review for an unlisted external read", async (t) => {
  let review: unknown;
  const fixture = createExportFixture(t, {
    presentPermissionReview(request) {
      review = request;
      return Promise.resolve({
        allowed: false,
        decision: "deny",
        steering: "keep it private",
      });
    },
  });
  const file = join(fixture.root, "external.txt");
  writeFileSync(file, "fixture");
  const canonical = realpathSync(file);
  const project = realpathSync(join(fixture.root, "project", "nested"));

  const read = await fixture.readPath(file, "check the fixture", {
    hasUI: true,
    mode: "tui",
  });

  assert.deepEqual(read, {
    result: {
      block: true,
      reason: "User denied external read path. (reason: keep it private)",
    },
    delegated: false,
    path: canonical,
  });
  assert.deepEqual(review, {
    toolCallId: "read",
    title: "Allow external read path?",
    body: `pi wants to use read on a path outside the project directory.\n\nProject: ${project}\nPath: ${canonical}\n\nRules are stored under permissions.read in ${join(fixture.root, "permissions.toml")}.`,
  });
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "deny");
  assert.equal(audit.path, canonical);
  assert.equal(audit.steering, "keep it private");
});

for (const tool of ["grep", "find", "ls"] as const) {
  test(`Rust uses read policy for ${tool} but presents and audits its own external review`, async (t) => {
    const prompts: string[] = [];
    const fixture = createExportFixture(t);
    const file = join(fixture.root, "external.txt");
    writeFileSync(file, "fixture");
    const canonical = realpathSync(file);

    const read = await fixture.readPath(
      file,
      undefined,
      {
        hasUI: true,
        mode: "rpc",
        sessionManager: { getSessionId: () => `external-${tool}` },
        ui: {
          async confirm(title: string, body: string) {
            prompts.push(title, body);
            return false;
          },
        },
      },
      tool,
    );

    assert.deepEqual(read, {
      result: { block: true, reason: `User denied external ${tool} path.` },
      delegated: false,
      path: canonical,
    });
    assert.equal(prompts[0], `Allow external ${tool} path?`);
    assert.match(prompts[1], /Rules are stored under permissions\.read/);
    assert.equal(fixture.readAudit().tool, tool);
  });
}

test("Rust allows an external read once after RPC confirmation", async (t) => {
  const fixture = createExportFixture(t);
  const file = join(fixture.root, "external.txt");
  writeFileSync(file, "fixture");
  const canonical = realpathSync(file);
  const prompts: { title: string; body: string }[] = [];

  const read = await fixture.readPath(file, undefined, {
    hasUI: true,
    mode: "rpc",
    sessionManager: { getSessionId: () => "external-read" },
    ui: {
      async confirm(title: string, body: string) {
        prompts.push({ title, body });
        return true;
      },
    },
  });

  assert.deepEqual(read, {
    result: undefined,
    delegated: false,
    path: canonical,
  });
  assert.deepEqual(
    prompts.map(({ title }) => title),
    ["Allow external read path?"],
  );
  assert.ok(prompts[0].body.includes(`\nPath: ${canonical}\n`));
  const audit = fixture.readAudit();
  assert.equal(audit.tool, "read");
  assert.equal(audit.decision, "allow_once");
  assert.equal(audit.path, canonical);
});

for (const mode of [undefined, "tui"] as const) {
  test(`Rust uses confirm-only UI for external reads with mode ${mode ?? "unset"}`, async (t) => {
    let richReviews = 0;
    const fixture = createExportFixture(t, {
      presentPermissionReview() {
        richReviews++;
        return Promise.resolve({ allowed: false, decision: "deny" });
      },
    });
    const file = join(fixture.root, "external.txt");
    writeFileSync(file, "fixture");
    const prompts: string[] = [];

    const read = await fixture.readPath(file, undefined, {
      hasUI: true,
      mode,
      sessionManager: { getSessionId: () => "confirm-only-read" },
      ui: {
        async confirm(title: string) {
          prompts.push(title);
          return true;
        },
      },
    });

    assert.deepEqual(read, {
      result: undefined,
      delegated: false,
      path: realpathSync(file),
    });
    assert.equal(
      richReviews,
      0,
      "plain confirmation must skip the rich presenter",
    );
    assert.deepEqual(prompts, ["Allow external read path?"]);
    assert.equal(fixture.readAudit().decision, "allow_once");
  });
}

test("Rust enforces an ECMAScript-only read deny on non-path arguments before YOLO", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const file = join(fixture.root, "project", "nested", "internal.txt");
  writeFileSync(file, "fixture");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    '[permissions.read]\nallow = [{}]\ndeny = [{ reason = "^review(?= only)" }]\n',
  );

  const read = await fixture.readPath("internal.txt", "review only");

  assert.deepEqual(read, {
    result: {
      block: true,
      reason: "Blocked read: arguments match a configured deny rule.",
    },
    delegated: false,
    path: realpathSync(file),
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test("Rust and TypeScript agree on multi-field read rules", async (t) => {
  const source =
    '[permissions.read]\nallow = [{}]\ndeny = [{ path = "internal[.]txt$", reason = "^review$" }]\n';
  const { deny } = parsePermissionsTypescript(source).read;
  assert.equal(deny.length, 1);

  for (const { file, reason, blocked } of [
    { file: "internal.txt", reason: "review", blocked: true },
    { file: "internal.txt", reason: "other", blocked: false },
    { file: "public.txt", reason: "review", blocked: false },
    { file: "internal.txt", reason: undefined, blocked: false },
  ]) {
    await t.test(`${file}: ${reason ?? "missing reason"}`, async (caseTest) => {
      const fixture = createExportFixture(caseTest);
      const filePath = join(fixture.root, "project", "nested", file);
      writeFileSync(filePath, "fixture");
      writeFileSync(join(fixture.root, "permissions.toml"), source);
      const canonical = realpathSync(filePath);
      const argumentsForPolicy =
        reason === undefined
          ? { path: canonical }
          : { path: canonical, reason };

      assert.equal(matchesPermissionRule(deny[0], argumentsForPolicy), blocked);
      assert.deepEqual(await fixture.readPath(file, reason), {
        result: blocked
          ? {
              block: true,
              reason: "Blocked read: arguments match a configured deny rule.",
            }
          : undefined,
        delegated: false,
        path: canonical,
      });
    });
  }
});

test("Rust enforces a mixed-field read deny when both predicates match", async (t) => {
  const fixture = createExportFixture(t, { yolo: true });
  const file = join(fixture.root, "project", "nested", "internal.txt");
  writeFileSync(file, "fixture");
  writeFileSync(
    join(fixture.root, "permissions.toml"),
    '[permissions.read]\nallow = [{}]\ndeny = [{ path = "internal[.]txt$", reason = "^review(?= only)" }]\n',
  );

  const read = await fixture.readPath("internal.txt", "review only");

  assert.deepEqual(read, {
    result: {
      block: true,
      reason: "Blocked read: arguments match a configured deny rule.",
    },
    delegated: false,
    path: realpathSync(file),
  });
  assert.equal(fixture.readAudit().decision, "deny_pattern");
});

test(
  "Rust preserves implicit read permission at a POSIX filesystem root",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = createExportFixture(t);
    const file = join(fixture.root, "root-relative.txt");
    writeFileSync(file, "fixture");

    const read = await fixture.readPath(file, undefined, { cwd: "/" });

    assert.deepEqual(read, {
      result: undefined,
      delegated: false,
      path: realpathSync(file),
    });
    assert.throws(fixture.readAudit, { code: "ENOENT" });
  },
);

test("Rust uses host containment for canonical paths with drive letters", async (t) => {
  const cwd = "C:\\workspace";
  const inside = "C:\\workspace\\notes.txt";
  const outside = "D:\\notes.txt";
  const driveFileSystem = {
    relative: win32.relative,
    realpath(path: string) {
      switch (win32.normalize(path)) {
        case cwd:
          return cwd;
        case inside:
          return inside;
        case "C:\\workspace\\linked.txt":
          return outside;
        default:
          return realpathSync(path);
      }
    },
  };
  const fixture = createExportFixture(t, { fileSystem: driveFileSystem });

  assert.deepEqual(await fixture.readPath("notes.txt", undefined, { cwd }), {
    result: undefined,
    delegated: false,
    path: inside,
  });
  assert.deepEqual(await fixture.readPath("linked.txt", undefined, { cwd }), {
    result: {
      block: true,
      reason:
        "Blocked read: accessing paths outside the project requires explicit interactive permission or an allow rule.",
    },
    delegated: false,
    path: outside,
  });
  assert.equal(fixture.readAudit().decision, "deny_no_ui");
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
  nativeReview.togglePreview();
  const pinned = renderer(
    {
      data: {
        ...entry,
        pinned: true,
        callReference: 'Tool call: "preview-review"',
      },
    },
    {},
    rendererTheme,
  ) as { render(width: number): string[] };
  assert.deepEqual(pinned.render(80), [
    "theme:accent:theme:bold:◆ Active review — Awaiting permission",
    'theme:dim:Tool call: "preview-review"',
    "",
    "Body",
  ]);
  const wrongCall = renderer(
    { data: { ...entry, toolCallId: "wrong-call" } },
    {},
    rendererTheme,
  ) as { render(width: number): string[] };
  assert.deepEqual(wrongCall.render(80), []);

  const toolCallEvent = {
    toolName: "edit",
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
