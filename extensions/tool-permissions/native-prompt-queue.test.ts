import "../test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parsePermissions } from "./config.ts";
import { NATIVE_CONTRACT_VERSION } from "./native-contract.ts";
import { nodeHost } from "./node-host.ts";
import toolPermissionPolicy, { promptToolPermissionRequest } from "./index.ts";
import {
  NATIVE_PROMPT_QUEUE_NONCE,
  PromptQueueDecision,
  presentBoundPrompt,
  createPromptInteraction,
  type PromptInteraction,
} from "./native-prompt-queue.ts";
import {
  bundledNativePackagePath,
  requireNativePackage,
} from "./native-package.ts";

type VisiblePrompt = {
  handleInput(data: string): void;
  render(width: number): string[];
};

test("the WASM custom presenter finishes the Pi prompt only once", async () => {
  const prompt = createPromptInteraction(0);
  const completedWhileOpen: boolean[] = [];
  const outcome = await prompt.presentCustom(
    {
      confirm: async () => false,
      custom(factory) {
        return new Promise((resolve) => {
          const component = factory(
            { requestRender() {}, stop() {}, start() {} },
            {},
            {},
            (result) => {
              completedWhileOpen.push(prompt.isOpen());
              resolve(result);
            },
          ) as VisiblePrompt;
          component.handleInput("deny");
          component.handleInput("deny");
        });
      },
    },
    (_tui, _theme, _keys, finish) => ({
      render: () => [],
      handleInput: () => finish({ allowed: false, decision: "deny" }),
    }),
    () => false,
  );

  assert.deepEqual(outcome, { allowed: false, decision: "deny" });
  assert.deepEqual(completedWhileOpen, [false]);
});

test("the WASM custom presenter cancels an open prompt and removes its subscription", async () => {
  const native = requireNativePackage(bundledNativePackagePath()) as {
    PromptInteraction: new (count: number) => PromptInteraction;
  };
  const prompt = new native.PromptInteraction(0);
  const signal = new AbortController();
  let released = false;
  const outcome = await prompt.presentCustom(
    {
      confirm: async () => false,
      custom(factory) {
        return new Promise((resolve) => {
          const component = factory(
            { requestRender() {}, stop() {}, start() {} },
            {},
            {},
            resolve,
          ) as VisiblePrompt;
          signal.abort();
          // A stale UI event must not replace the cancellation.
          component.handleInput("deny");
        });
      },
    },
    (_tui, _theme, _keys, finish) => ({
      render: () => [],
      handleInput: () => finish({ allowed: false, decision: "deny" }),
    }),
    () => signal.signal.aborted,
    (abort) => {
      signal.signal.addEventListener("abort", abort);
      return () => {
        signal.signal.removeEventListener("abort", abort);
        released = true;
      };
    },
  );

  assert.deepEqual(outcome, { allowed: false, decision: "cancel" });
  assert.equal(released, true);
});

const noRuleDestination = {
  agentDir: () => assert.fail("no policy destination is expected"),
  configDirName: ".pi",
  trustEntry: () => null,
};

test("WASM drives activated steering without a generic TypeScript dispatcher", () => {
  const prompt = createPromptInteraction(0);
  const verdicts: unknown[] = [];
  const actions: string[] = [];
  const expansion = {
    expanded: true,
    getToolsExpanded() {
      return this.expanded;
    },
    setToolsExpanded(expanded: boolean) {
      this.expanded = expanded;
    },
  };
  const host = {
    decode: (key: string) => ({
      expand: key === "expand",
      tab: key === "tab",
      escape: false,
      approve: false,
      deny: key === "deny",
      saveUser: false,
      saveProject: false,
      editUserRule: false,
      editProjectRule: false,
      subcommands: false,
    }),
    editorMode: () => "plain" as const,
    cancelled: () => false,
    activated: {
      inlineExpansion: expansion,
      redraw: () => actions.push("redraw"),
      forwardToEditor: (data: string, focused: boolean) =>
        actions.push(`editor:${data}:${focused}`),
      steeringText: () => "  choose another file  ",
      finish: (outcome: unknown) => verdicts.push(outcome),
      persistence: {
        nodeHost,
        projectConfig: noRuleDestination,
        report: () => assert.fail("unexpected rule save"),
      },
      editor: {
        launch: () => assert.fail("unexpected editor launch"),
        report: (message: string) => assert.fail(message),
      },
    },
  };

  const component = {
    focused: true,
    handleInput: prompt.createInputHandler(host),
  };
  component.handleInput("expand");
  assert.equal(expansion.expanded, false);
  component.handleInput("tab");
  component.handleInput("x");
  component.handleInput("deny");

  assert.deepEqual(verdicts, [
    { allowed: false, decision: "deny", steering: "choose another file" },
  ]);
  assert.deepEqual(actions, ["redraw", "redraw", "editor:x:true"]);
});

test("WASM resolves activated rule keys to typed operations without legacy dispatch", () => {
  const prompt = createPromptInteraction(1);
  const effects: Array<[string, ...unknown[]]> = [];
  let editorText = "  ";
  const host = {
    decode: (key: string) => ({
      expand: false,
      tab: false,
      escape: false,
      approve: false,
      deny: false,
      saveUser: key === "user-save",
      saveProject: key === "project-save",
      editUserRule: key === "user-edit",
      editProjectRule: false,
      subcommands: false,
    }),
    editorMode: () => "plain" as const,
    cancelled: () => false,
    activated: {
      redraw: () => assert.fail("unexpected redraw"),
      forwardToEditor: () => assert.fail("unexpected editor input"),
      steeringText: () => editorText,
      finish: (outcome: unknown) => effects.push(["finish", outcome]),
      persistence: {
        nodeHost,
        projectConfig: noRuleDestination,
        report: (intent: string, scope: string, result: { outcome: string }) =>
          effects.push(["save", intent, scope, result.outcome]),
      },
      editor: {
        launch: () => assert.fail("an unbound editor must not launch"),
        report: (message: string) => assert.fail(message),
      },
    },
  };
  const input = prompt.createInputHandler(host);

  input("project-save");
  prompt.openSubcommands();
  input("user-save");
  prompt.closeSubcommands();
  input("user-edit");
  assert.equal(
    prompt.beginRuleEdit(),
    true,
    "an unbound edit must release the editor",
  );
  prompt.endRuleEdit();
  prompt.navigateSteering("tab", "plain");
  input("user-save"); // Blank steering must not save a rule.
  editorText = "  keep the output short  ";
  input("user-save");

  assert.deepEqual(effects, [
    ["save", "review", "project", "failed"],
    ["save", "subcommands", "user", "failed"],
    ["save", "steering", "user", "failed"],
  ]);
});

test("a WASM review save persists the rule before allowing the current call", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-wasm-review-save-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destination = join(root, "permissions.toml");
  const rule = { path: "^/work/notes\\.txt$" };
  const native = requireNativePackage(bundledNativePackagePath()) as {
    PromptInteraction: new (count: number) => {
      persistRule(
        intent: string,
        request: unknown,
        host: unknown,
        config: unknown,
      ): string | { outcome: string };
    };
  };
  const interaction = new native.PromptInteraction(0);
  // The previous ABI can settle successfully, but this function never writes a file.
  const request = Object.assign(() => true, {
    cwd: root,
    scope: "user",
    tool: "read",
    ruleJson: JSON.stringify(rule),
  });
  const result = interaction.persistRule("review", request, nodeHost, {
    agentDir: () => root,
    configDirName: ".pi",
    trustEntry: () => null,
  });

  assert.equal(
    typeof result === "string" ? result : result.outcome,
    "allow_current",
  );
  assert.ok(
    existsSync(destination),
    "allow-current must follow a persisted rule",
  );
  assert.deepEqual(
    parsePermissions(readFileSync(destination, "utf8")).read?.allow,
    [rule],
  );
});

test("WASM saves only the selected subcommands and leaves the current call in review", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-wasm-subcommand-save-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prompt = createPromptInteraction(3);
  assert.equal(prompt.openSubcommands(), true);
  assert.equal(prompt.selectSubcommand("2"), true);

  const result = prompt.persistRule(
    "subcommands",
    {
      cwd: root,
      scope: "user",
      tool: "bash",
      subcommands: ["jj status", "not selected", "echo a.b"],
    },
    nodeHost,
    {
      agentDir: () => root,
      configDirName: ".pi",
      trustEntry: () => null,
    },
  );

  assert.equal(result.outcome, "saved_for_future");
  assert.equal(result.count, 2);
  assert.equal(prompt.isOpen(), true);
  const saved = parsePermissions(
    readFileSync(join(root, "permissions.toml"), "utf8"),
  );
  assert.deepEqual(saved.bash?.allow, [
    { command: "^jj status$" },
    { command: "^echo a\\.b$" },
  ]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test(
  "disposing a WASM host prevents a late prompt from authorizing a new host",
  { timeout: 15000 },
  () => {
    const script = `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const loader = path.resolve('native/generated/index.wasi.cjs');
    const request = { version: 1, operation: 'prompt_queue', nonce: 'test', toolCallId: 'reused-id' };
    (async () => {
      let native = require(loader);
      let settle;
      let opened;
      const presented = new Promise(resolve => { opened = resolve; });
      let oldResult;
      let queuedOpened = false;
      native.decidePrompt(request, () => { opened(); return new Promise(resolve => { settle = resolve; }); }).then(result => { oldResult = result; }, () => {});
      native.decidePrompt({ ...request, toolCallId: 'queued-old' }, async () => { queuedOpened = true; return { decision: 'allow' }; }).then(result => { if (result.decision === 'allow') oldResult = result; }, () => {});
      await presented;
      delete require.cache[require.resolve(loader)];
      const parallel = require(loader);
      const independent = await parallel.decidePrompt(request, async () => ({ decision: 'deny' }));
      assert.equal(independent.decision, 'deny');
      await parallel[Symbol.for('napi.rs.wasi.dispose')]();
      await native[Symbol.for('napi.rs.wasi.dispose')]();
      delete require.cache[require.resolve(loader)];
      native = require(loader);
      let finishNew;
      let openNew;
      const newPresented = new Promise(resolve => { openNew = resolve; });
      const pendingNew = native.decidePrompt(request, () => { openNew(); return new Promise(resolve => { finishNew = resolve; }); });
      await newPresented;
      settle({ decision: 'allow' });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(queuedOpened, false, 'queued old presenter must not open after disposal');
      assert.notEqual(oldResult?.decision, 'allow', 'disposed requests must not authorize');
      finishNew({ decision: 'deny' });
      const result = await pendingNew;
      assert.equal(result.toolCallId, 'reused-id');
      assert.equal(result.decision, 'deny');
      await native[Symbol.for('napi.rs.wasi.dispose')]();
      console.log('lifecycle-complete');
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 12000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.match(
      result.stdout,
      /lifecycle-complete/,
      "the lifecycle must finish, not exit with pending promises",
    );
  },
);

test("the WASM runtime awaits a JavaScript promise without blocking the event loop", async () => {
  const native = requireNativePackage(bundledNativePackagePath()) as {
    traceAsyncPromise(promise: Promise<string>): Promise<string>;
  };
  const input = deferred<string>();
  const result = native.traceAsyncPromise(input.promise);

  assert.ok(result instanceof Promise, "the Rust tracer must return a promise");
  setImmediate(() => input.resolve("async runtime progressed"));
  assert.equal(await result, "async runtime progressed");
});

test("an allow stays bound to the tool-call that opened the prompt", async () => {
  const toolCallId = "call-allow";
  const result = await presentBoundPrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId,
    },
    () => ({ decision: PromptQueueDecision.Allow }),
  );
  console.log(
    JSON.stringify({
      toolCallId,
      ok: result.ok,
      boundId: result.toolCallId,
      decision: result.decision,
    }),
  );

  assert.deepEqual(
    {
      ok: result.ok,
      toolCallId: result.toolCallId,
      decision: result.decision,
    },
    { ok: true, toolCallId, decision: PromptQueueDecision.Allow },
  );
});

test("an asynchronous prompt allow stays bound to its tool-call", async () => {
  const toolCallId = "call-async-allow";
  const result = await presentBoundPrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId,
    },
    async () => ({ decision: PromptQueueDecision.Allow }),
  );

  assert.deepEqual(
    {
      ok: result.ok,
      toolCallId: result.toolCallId,
      decision: result.decision,
    },
    { ok: true, toolCallId, decision: PromptQueueDecision.Allow },
  );
});

test(
  "a second prompt waits until the active prompt settles",
  { timeout: 5000 },
  async () => {
    const activeDecision = deferred<PromptQueueDecision>();
    const presented: string[] = [];
    const opened = deferred<void>();
    const requestFor = (toolCallId: string) => ({
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue" as const,
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId,
    });
    const first = presentBoundPrompt(
      requestFor("call-first"),
      async (prompt) => {
        presented.push(prompt.toolCallId);
        opened.resolve();
        return activeDecision.promise.then((decision) => ({ decision }));
      },
    );
    const second = presentBoundPrompt(
      requestFor("call-second"),
      async (prompt) => {
        presented.push(prompt.toolCallId);
        return { decision: PromptQueueDecision.Deny };
      },
    );

    await opened.promise;
    assert.deepEqual(presented, ["call-first"]);
    activeDecision.resolve(PromptQueueDecision.Allow);

    assert.deepEqual(await first, {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      ok: true,
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId: "call-first",
      decision: PromptQueueDecision.Allow,
    });
    assert.deepEqual(await second, {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      ok: true,
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId: "call-second",
      decision: PromptQueueDecision.Deny,
    });
    assert.deepEqual(presented, ["call-first", "call-second"]);
  },
);

test(
  "a native queue fails closed on UI rejection before presenting the next module's prompt",
  { timeout: 5000 },
  async () => {
    const firstModule = await import(
      new URL("./native-prompt-queue.ts?extension=first", import.meta.url).href
    );
    const secondModule = await import(
      new URL("./native-prompt-queue.ts?extension=second", import.meta.url).href
    );
    const presented: string[] = [];
    const rejectedUi = deferred<PromptQueueDecision>();
    const opened = deferred<void>();
    const requestFor = (toolCallId: string) => ({
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue" as const,
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId,
    });

    const first = firstModule.presentBoundPrompt(
      requestFor("call-rejected-ui"),
      async (prompt: { toolCallId: string }) => {
        presented.push(prompt.toolCallId);
        opened.resolve();
        return rejectedUi.promise.then((decision) => ({ decision }));
      },
    );
    const second = secondModule.presentBoundPrompt(
      requestFor("call-after-rejection"),
      async (prompt: { toolCallId: string }) => {
        presented.push(prompt.toolCallId);
        return { decision: PromptQueueDecision.Allow };
      },
    );

    await opened.promise;
    assert.deepEqual(presented, ["call-rejected-ui"]);
    rejectedUi.reject(new Error("Pi UI failed"));

    assert.deepEqual(await first, {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      ok: false,
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId: "call-rejected-ui",
      decision: PromptQueueDecision.Deny,
    });
    assert.deepEqual(await second, {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      ok: true,
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId: "call-after-rejection",
      decision: PromptQueueDecision.Allow,
    });
    assert.deepEqual(presented, ["call-rejected-ui", "call-after-rejection"]);
  },
);

test(
  "a malformed presenter result denies and releases the next prompt",
  { timeout: 5000 },
  async () => {
    const native = requireNativePackage(bundledNativePackagePath()) as {
      decidePrompt(
        request: {
          version: number;
          operation: string;
          nonce: string;
          toolCallId: string;
        },
        present: (id: string) => Promise<unknown>,
      ): Promise<{ ok: boolean; decision: string; toolCallId: string }>;
    };
    const request = (toolCallId: string) => ({
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId,
    });
    const first = native.decidePrompt(request("malformed-first"), async () => ({
      decision: "unexpected",
    }));
    const second = native.decidePrompt(request("malformed-next"), async () => ({
      decision: PromptQueueDecision.Allow,
    }));
    assert.deepEqual(await first, {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      ok: false,
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId: "malformed-first",
      decision: PromptQueueDecision.Deny,
    });
    assert.equal((await second).decision, PromptQueueDecision.Allow);
  },
);

test(
  "a synchronous presenter throw denies and releases the next prompt",
  { timeout: 5000 },
  async () => {
    const native = requireNativePackage(bundledNativePackagePath()) as {
      decidePrompt(
        request: {
          version: number;
          operation: string;
          nonce: string;
          toolCallId: string;
        },
        present: (id: string) => Promise<{ decision: PromptQueueDecision }>,
      ): Promise<{ ok: boolean; decision: string; toolCallId: string }>;
    };
    const request = (toolCallId: string) => ({
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId,
    });
    const first = native.decidePrompt(request("throw-first"), () => {
      throw new Error("presenter failed");
    });
    const second = native.decidePrompt(request("throw-next"), async () => ({
      decision: PromptQueueDecision.Allow,
    }));
    assert.deepEqual(await first, {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      ok: false,
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId: "throw-first",
      decision: PromptQueueDecision.Deny,
    });
    assert.equal((await second).decision, PromptQueueDecision.Allow);
  },
);

test(
  "the native boundary queues a later prompt until the active UI settles",
  { timeout: 5000 },
  async () => {
    type NativePromptQueue = {
      decidePrompt(
        request: {
          version: number;
          operation: string;
          nonce: string;
          toolCallId: string;
        },
        present: (
          toolCallId: string,
        ) => Promise<{ decision: PromptQueueDecision }>,
      ): Promise<unknown>;
    };
    const native = requireNativePackage(
      bundledNativePackagePath(),
    ) as NativePromptQueue;
    const activeDecision = deferred<PromptQueueDecision>();
    const presented: string[] = [];
    const opened = deferred<void>();
    const requestFor = (toolCallId: string) => ({
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId,
    });

    const first = native.decidePrompt(
      requestFor("call-native-first"),
      async (id) => {
        presented.push(id);
        opened.resolve();
        return activeDecision.promise.then((decision) => ({ decision }));
      },
    );
    const second = native.decidePrompt(
      requestFor("call-native-second"),
      async (id) => {
        presented.push(id);
        return { decision: PromptQueueDecision.Deny };
      },
    );

    await opened.promise;
    assert.deepEqual(presented, ["call-native-first"]);
    activeDecision.resolve(PromptQueueDecision.Allow);
    await Promise.all([first, second]);
    assert.deepEqual(presented, ["call-native-first", "call-native-second"]);
  },
);

test("the native presenter runs asynchronously on the JavaScript event loop", async () => {
  const native = requireNativePackage(bundledNativePackagePath()) as {
    decidePrompt(
      request: {
        version: number;
        operation: string;
        nonce: string;
        toolCallId: string;
      },
      present: (id: string) => Promise<{ decision: PromptQueueDecision }>,
    ): Promise<unknown>;
  };
  let presenterCalled = false;
  const result = native.decidePrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId: "call-async-presenter",
    },
    async () => {
      presenterCalled = true;
      return { decision: PromptQueueDecision.Deny };
    },
  );

  assert.equal(presenterCalled, false, "presenter must not run inline");
  await result;
  assert.equal(presenterCalled, true);
});

test("steering stays bound to the prompt that submitted it", async () => {
  const toolCallId = "call-steering";
  const result = await presentBoundPrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId,
    },
    async () => ({
      decision: PromptQueueDecision.Steer,
      steering: "use the project policy instead",
    }),
  );

  assert.deepEqual(result, {
    version: NATIVE_CONTRACT_VERSION,
    operation: "prompt_queue",
    ok: true,
    nonce: NATIVE_PROMPT_QUEUE_NONCE,
    toolCallId,
    decision: PromptQueueDecision.Steer,
    steering: "use the project policy instead",
  });
});

test(
  "a non-boolean host confirmation cannot authorize the queued request",
  { timeout: 5000 },
  async () => {
    const result = await promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: "/workspace/project",
        hasUI: true,
        mode: "rpc",
        sessionId: "malformed-host-confirmation",
        ui: {
          async confirm() {
            return "yes" as unknown as boolean;
          },
        },
      },
      {
        actor: { kind: "main" },
        toolName: "read",
        input: { path: "notes.md" },
        cwd: "/workspace/project",
        toolCallId: "malformed-host-confirmation",
      },
    );
    assert.equal(result, "deny");
  },
);

test(
  "an aborted permission request cannot allow after a late UI confirmation",
  { timeout: 5000 },
  async () => {
    const controller = new AbortController();
    const confirmation = deferred<boolean>();
    const opened = deferred<void>();
    const pending = promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: "/workspace/project",
        hasUI: true,
        mode: "rpc",
        sessionId: "late-confirmation",
        signal: controller.signal,
        ui: {
          confirm: async () => {
            opened.resolve();
            return confirmation.promise;
          },
        },
      },
      {
        actor: { kind: "main" },
        toolName: "read",
        input: { path: "notes.md" },
        cwd: "/workspace/project",
        toolCallId: "late-confirmation-call",
      },
    );
    await opened.promise;
    controller.abort();
    confirmation.resolve(true);
    assert.notEqual(await pending, "allow");
  },
);

test(
  "a cancelled queued request never opens its permission UI",
  { timeout: 5000 },
  async () => {
    const firstConfirmation = deferred<boolean>();
    const opened = deferred<void>();
    const controller = new AbortController();
    let secondOpened = false;
    const request = (toolCallId: string) => ({
      actor: { kind: "main" as const },
      toolName: "read",
      input: { path: "notes.md" },
      cwd: "/workspace/project",
      toolCallId,
    });
    const first = promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: "/workspace/project",
        hasUI: true,
        mode: "rpc",
        sessionId: "queued-cancel-first",
        ui: {
          confirm: async () => {
            opened.resolve();
            return firstConfirmation.promise;
          },
        },
      },
      request("queued-cancel-first"),
    );
    await opened.promise;
    const second = promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: "/workspace/project",
        hasUI: true,
        mode: "rpc",
        sessionId: "queued-cancel-second",
        signal: controller.signal,
        ui: {
          confirm: async () => {
            secondOpened = true;
            return true;
          },
        },
      },
      request("queued-cancel-second"),
    );
    controller.abort();
    const cancelled = await Promise.race([
      second,
      new Promise<"still-pending">((resolve) =>
        setTimeout(() => resolve("still-pending"), 100),
      ),
    ]);
    firstConfirmation.resolve(false);
    assert.equal(await first, "deny");
    assert.notEqual(
      cancelled,
      "still-pending",
      "queued cancellation must settle before the active prompt",
    );
    assert.notEqual(await second, "allow");
    assert.equal(secondOpened, false);
  },
);

test(
  "cancellation settles even when the UI ignores abort",
  { timeout: 5000 },
  async () => {
    const controller = new AbortController();
    const confirmation = deferred<boolean>();
    const opened = deferred<void>();
    const pending = promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: "/workspace/project",
        hasUI: true,
        mode: "rpc",
        sessionId: "ignored-abort",
        signal: controller.signal,
        ui: {
          confirm: async () => {
            opened.resolve();
            return confirmation.promise;
          },
        },
      },
      {
        actor: { kind: "main" },
        toolName: "read",
        input: { path: "notes.md" },
        cwd: "/workspace/project",
        toolCallId: "ignored-abort-call",
      },
    );
    await opened.promise;
    const later = promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: "/workspace/project",
        hasUI: true,
        mode: "rpc",
        sessionId: "after-ignored-abort",
        ui: { confirm: async () => true },
      },
      {
        actor: { kind: "main" },
        toolName: "read",
        input: { path: "other.md" },
        cwd: "/workspace/project",
        toolCallId: "after-ignored-abort-call",
      },
    );
    controller.abort();
    const result = await Promise.race([
      pending,
      new Promise<"still-pending">((resolve) =>
        setTimeout(() => resolve("still-pending"), 100),
      ),
    ]);
    const laterResult = await Promise.race([
      later,
      new Promise<"still-pending">((resolve) =>
        setTimeout(() => resolve("still-pending"), 100),
      ),
    ]);
    confirmation.resolve(true);
    await pending;
    assert.notEqual(
      result,
      "still-pending",
      "cancellation must settle without UI cooperation",
    );
    assert.equal(
      laterResult,
      "allow",
      "later prompts must progress before the old UI settles",
    );
  },
);

test(
  "session shutdown rejects a late permission confirmation",
  { timeout: 5000 },
  async () => {
    const handlers = new Map<
      string,
      (event: unknown, ctx: unknown) => unknown
    >();
    toolPermissionPolicy({
      on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(name, handler);
      },
      registerCommand() {},
      registerEntryRenderer() {},
    } as never);
    const confirmation = deferred<boolean>();
    const opened = deferred<void>();
    const pending = promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: "/workspace/project",
        hasUI: true,
        mode: "rpc",
        sessionId: "shutdown-test",
        ui: {
          confirm: async () => {
            opened.resolve();
            return confirmation.promise;
          },
        },
      },
      {
        actor: { kind: "main" },
        toolName: "read",
        input: { path: "notes.md" },
        cwd: "/workspace/project",
        toolCallId: "shutdown-test-call",
      },
    );
    await opened.promise;
    assert.ok(handlers.get("session_shutdown"));
    await handlers.get("session_shutdown")?.(
      {},
      { sessionId: "shutdown-test" },
    );
    confirmation.resolve(true);
    assert.notEqual(await pending, "allow");
  },
);

test(
  "cancellation during key decoding prevents further prompt actions",
  { timeout: 5000 },
  async () => {
    const controller = new AbortController();
    const opened = deferred<VisiblePrompt>();
    let redraws = 0;
    const pending = promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: "/workspace/project",
        hasUI: true,
        mode: "tui",
        sessionId: "abort-during-key-decode",
        signal: controller.signal,
        ui: {
          confirm: async () => false,
          custom(factory) {
            return new Promise((done) => {
              const prompt = factory(
                {
                  requestRender() {
                    redraws += 1;
                  },
                  stop() {},
                  start() {},
                },
                {},
                {
                  matches() {
                    controller.abort();
                    return false;
                  },
                },
                done,
              ) as VisiblePrompt;
              opened.resolve(prompt);
            });
          },
        },
      },
      {
        actor: { kind: "main" },
        toolName: "read",
        input: { path: "notes.md" },
        cwd: "/workspace/project",
        toolCallId: "abort-during-key-decode",
      },
    );
    (await opened.promise).handleInput("\t");
    assert.equal(await pending, "cancel");
    assert.equal(redraws, 0, "a cancelled key must not dispatch an action");
  },
);

test(
  "a cancelled custom factory does not prepare an editor",
  { timeout: 5000 },
  async () => {
    const controller = new AbortController();
    const delayedFactory = deferred<() => void>();
    let editorSetups = 0;
    const ui = {
      confirm: async () => false,
      getEditorComponent() {
        editorSetups += 1;
        return undefined;
      },
      custom<T>(
        factory: (
          tui: { requestRender(): void; stop(): void; start(): void },
          theme: unknown,
          keys: unknown,
          done: (result: T) => void,
        ) => unknown,
      ): Promise<T> {
        return new Promise<T>((done) => {
          delayedFactory.resolve(() => {
            factory(
              { requestRender() {}, stop() {}, start() {} },
              {},
              {},
              done,
            );
          });
        });
      },
    };
    const request = {
      actor: { kind: "main" as const },
      toolName: "read",
      input: { path: "notes.md" },
      cwd: "/workspace/project",
    };
    const pending = promptToolPermissionRequest(
      { sendUserMessage() {} },
      {
        cwd: request.cwd,
        hasUI: true,
        mode: "tui",
        sessionId: "late-prompt-factory",
        signal: controller.signal,
        ui,
      },
      request,
    );
    const create = await delayedFactory.promise;
    controller.abort();
    create();
    assert.equal(await pending, "cancel");
    assert.equal(
      await promptToolPermissionRequest(
        { sendUserMessage() {} },
        {
          cwd: request.cwd,
          hasUI: true,
          mode: "rpc",
          sessionId: "after-late-prompt-factory",
          ui: { confirm: async () => false },
        },
        request,
      ),
      "deny",
      "the next queued request can still run",
    );
    assert.equal(editorSetups, 0);
  },
);

test("promptToolPermissionRequest holds the native queue until the visible prompt settles", async () => {
  const components: VisiblePrompt[] = [];
  let renders = 0;
  const pending = promptToolPermissionRequest(
    { sendUserMessage() {} },
    {
      cwd: "/workspace/project",
      hasUI: true,
      mode: "tui",
      sessionId: "native-live-prompt",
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
            const component = factory(
              {
                requestRender() {
                  renders += 1;
                },
                stop() {},
                start() {},
              },
              {
                fg: (_color: string, text: string) => text,
                bold: (text: string) => text,
              },
              {},
              resolve,
            );
            components.push(component as VisiblePrompt);
          });
        },
      },
    },
    {
      actor: { kind: "main" },
      toolName: "read",
      input: { path: "notes.md" },
      cwd: "/workspace/project",
      toolCallId: "call-live-prompt",
    },
  );

  const deadline = Date.now() + 1000;
  while (components.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(components.length, 1);
  assert.match(
    components[0].render(100).join("\n"),
    /Allow the main agent to use read\?/,
  );

  const native = requireNativePackage(bundledNativePackagePath()) as {
    decidePrompt(
      request: {
        version: number;
        operation: string;
        nonce: string;
        toolCallId: string;
      },
      present: (
        toolCallId: string,
      ) => Promise<{ decision: PromptQueueDecision }>,
    ): Promise<unknown>;
  };
  let nativePresented = false;
  const queued = native.decidePrompt(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "prompt_queue",
      nonce: NATIVE_PROMPT_QUEUE_NONCE,
      toolCallId: "call-after-live-prompt",
    },
    async () => {
      nativePresented = true;
      return { decision: PromptQueueDecision.Deny };
    },
  );

  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      nativePresented,
      false,
      "promptToolPermissionRequest must hold the native queue until the visible prompt settles",
    );
    components[0].handleInput("\x04");
    assert.equal(await pending, "deny");
    const settledRenders = renders;
    components[0].handleInput("\t");
    assert.equal(
      renders,
      settledRenders,
      "a settled prompt no longer accepts input",
    );
    await queued;
    assert.equal(nativePresented, true);
  } finally {
    if (components[0]) components[0].handleInput("\x04");
    await Promise.allSettled([pending, queued]);
  }
});
