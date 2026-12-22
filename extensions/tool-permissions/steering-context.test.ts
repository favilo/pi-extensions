import "../test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stringify as stringifyToml } from "smol-toml";

type ToolCallHandler = (
  event: {
    toolName: string;
    toolCallId?: string;
    input: Record<string, unknown>;
  },
  ctx: unknown,
) => Promise<unknown>;

type PromptComponent = {
  handleInput(data: string): void;
  render(width: number): string[];
};

type ToolResultHandler = (
  event: {
    toolCallId: string;
    content: Array<{ type: string; text?: string }>;
  },
  ctx: unknown,
) => unknown;

type Harness = {
  toolCall: ToolCallHandler;
  toolResult: ToolResultHandler;
  steerMessages: Array<{ text: string; options: unknown }>;
  prompts: PromptComponent[];
  promptOpened: Array<Promise<void>>;
  notifyPromptOpened: Array<() => void>;
  project: string;
  cleanup: () => void;
};

const theme = new Proxy(
  {},
  {
    get: (_target, property) =>
      property === "editorTheme"
        ? undefined
        : (...args: unknown[]) => String(args[args.length - 1]),
  },
);

async function steeringHarness(): Promise<Harness> {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-steering-agent-"));
  writeFileSync(
    join(agentDir, "permissions.toml"),
    stringifyToml({ permissions: {} }),
  );
  const project = mkdtempSync(join(tmpdir(), "pi-steering-project-"));

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const handlers = new Map<string, unknown>();
  const steerMessages: Array<{ text: string; options: unknown }> = [];
  const prompts: PromptComponent[] = [];
  const notifyPromptOpened: Array<() => void> = [];
  const promptOpened = Array.from(
    { length: 2 },
    (_, index) =>
      new Promise<void>((resolve) => {
        notifyPromptOpened[index] = resolve;
      }),
  );
  const { default: toolPermissionPolicy } = await import(
    `./index.ts?steering-context=${encodeURIComponent(agentDir)}`
  );
  toolPermissionPolicy({
    registerCommand() {},
    registerEntryRenderer() {},
    on(event: string, handler: unknown) {
      handlers.set(event, handler);
    },
    getAllTools: () => [],
    sendUserMessage(text: string, options: unknown) {
      steerMessages.push({ text, options });
    },
  } as never);

  return {
    toolCall: handlers.get("tool_call") as ToolCallHandler,
    toolResult: handlers.get("tool_result") as ToolResultHandler,
    steerMessages,
    prompts,
    promptOpened,
    notifyPromptOpened,
    project,
    cleanup: () => {
      if (previousAgentDir === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(project, { recursive: true, force: true });
    },
  };
}

function promptingCtx(
  harness: Harness,
  getEditorComponent?: () => unknown,
  tui = { requestRender() {}, stop() {}, start() {} },
  notify: (message: string) => void = () => {},
): unknown {
  return {
    cwd: harness.project,
    hasUI: true,
    mode: "tui",
    sessionId: "steering-context-test",
    ui: {
      notify,
      getEditorComponent,
      custom(
        factory: (
          tui: unknown,
          t: unknown,
          kb: unknown,
          finish: (result: unknown) => void,
        ) => PromptComponent,
      ) {
        return new Promise((resolve) => {
          const component = factory(tui, theme, {}, resolve);
          harness.prompts.push(component);
          harness.notifyPromptOpened[harness.prompts.length - 1]?.();
        });
      },
    },
  };
}

function typeText(text: string): string[] {
  return [...text];
}

const TAB = "\t";
const ESC = "\x1b";
const CTRL_D = "\x04";
const CTRL_Y = "\x19";

test(
  "plain review can render and deny without using the inactive steering editor",
  { timeout: 5000 },
  async () => {
    const harness = await steeringHarness();
    try {
      let editorReads = 0;
      let editorRenders = 0;
      const pending = harness.toolCall(
        {
          toolName: "bash",
          toolCallId: "inactive-steering",
          input: { command: "echo fixture" },
        },
        promptingCtx(harness, () => () => ({
          render() {
            editorRenders += 1;
            return [];
          },
          getText() {
            editorReads += 1;
            return "";
          },
        })),
      );
      await harness.promptOpened[0];
      const prompt = harness.prompts[0];
      const screen = prompt.render(120).join("\n");
      prompt.handleInput(CTRL_D);
      assert.equal(((await pending) as { block: boolean }).block, true);
      assert.match(screen, /Tab steering • Ctrl\+D deny/);
      assert.match(screen, /Ctrl\+A allow\+save project/);
      assert.match(screen, /Ctrl\+Shift\+A allow\+save user/);
      assert.equal(editorReads, 0);
      assert.equal(editorRenders, 0);
      assert.deepEqual(
        prompt.render(120),
        [],
        "settled components no longer draw prompt chrome",
      );
    } finally {
      harness.cleanup();
    }
  },
);

test(
  "steering reads the editor on submission, not on each input",
  { timeout: 5000 },
  async () => {
    const harness = await steeringHarness();
    try {
      let editorReads = 0;
      let text = "";
      const pending = harness.toolCall(
        {
          toolName: "bash",
          toolCallId: "steering-submit",
          input: { command: "echo fixture" },
        },
        promptingCtx(harness, () => () => ({
          render: () => [],
          handleInput(data: string) {
            text += data;
          },
          getText() {
            editorReads += 1;
            return text;
          },
        })),
      );
      await harness.promptOpened[0];
      for (const key of [TAB, " ", "try again", " "])
        harness.prompts[0].handleInput(key);
      const readsBeforeSubmission = editorReads;
      harness.prompts[0].handleInput(CTRL_D);
      const result = await pending;
      assert.equal(
        readsBeforeSubmission,
        0,
        "input must not sample the editor before submission",
      );
      assert.equal(editorReads, 1);
      assert.match(JSON.stringify(result), /reason: try again\)/);
    } finally {
      harness.cleanup();
    }
  },
);

test(
  "subcommand review ignores pasted text that only starts with a selection number",
  { timeout: 5000 },
  async () => {
    const harness = await steeringHarness();
    try {
      const pending = harness.toolCall(
        {
          toolName: "bash",
          toolCallId: "subcommand-selection",
          input: { command: "echo one && echo two" },
        },
        promptingCtx(harness),
      );
      await harness.promptOpened[0];
      const prompt = harness.prompts[0];
      try {
        prompt.handleInput("\x13");
        assert.match(prompt.render(120).join("\n"), /\[x\] 2\. echo two/);
        prompt.handleInput("2notes");
        assert.match(prompt.render(120).join("\n"), /\[x\] 2\. echo two/);
        prompt.handleInput("2");
        assert.match(prompt.render(120).join("\n"), /\[ \] 2\. echo two/);
      } finally {
        prompt.handleInput(ESC);
        prompt.handleInput(CTRL_D);
        await pending;
      }
    } finally {
      harness.cleanup();
    }
  },
);

test(
  "repeated edit shortcuts launch only one rule editor at a time",
  { timeout: 5000, skip: process.platform === "win32" },
  async () => {
    const harness = await steeringHarness();
    const previousVisual = process.env.VISUAL;
    const program = join(harness.project, "editor");
    writeFileSync(program, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    process.env.VISUAL = program;
    try {
      let editorLaunches = 0;
      let editorExits = 0;
      let notifyEditorsExited!: () => void;
      const editorsExited = new Promise<void>((resolve) => {
        notifyEditorsExited = resolve;
      });
      const pending = harness.toolCall(
        {
          toolName: "bash",
          toolCallId: "rule-editor-reentry",
          input: { command: "echo fixture" },
        },
        promptingCtx(harness, undefined, {
          requestRender() {},
          stop() {
            editorLaunches += 1;
          },
          start() {
            if (++editorExits === editorLaunches) notifyEditorsExited();
          },
        }),
      );
      await harness.promptOpened[0];
      const prompt = harness.prompts[0];
      prompt.handleInput("\x05");
      prompt.handleInput("\x05");
      await editorsExited;
      prompt.handleInput(CTRL_D);
      await pending;
      assert.equal(editorLaunches, 1);
    } finally {
      if (previousVisual === undefined) delete process.env.VISUAL;
      else process.env.VISUAL = previousVisual;
      harness.cleanup();
    }
  },
);

test(
  "a failed edited-rule save reports the failure and leaves the call awaiting review",
  { timeout: 5000, skip: process.platform === "win32" },
  async () => {
    const harness = await steeringHarness();
    const previousVisual = process.env.VISUAL;
    const program = join(harness.project, "editor");
    writeFileSync(program, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    process.env.VISUAL = program;
    try {
      let notifyEditorExited!: () => void;
      const editorExited = new Promise<void>((resolve) => {
        notifyEditorExited = resolve;
      });
      const messages: string[] = [];
      let settled = false;
      const pending = harness
        .toolCall(
          {
            toolName: "bash",
            toolCallId: "failed-edited-rule-save",
            input: { command: "echo fixture" },
          },
          promptingCtx(
            harness,
            undefined,
            {
              requestRender() {},
              stop() {},
              start: notifyEditorExited,
            },
            (message) => messages.push(message),
          ),
        )
        .then((result) => {
          settled = true;
          return result;
        });
      await harness.promptOpened[0];
      const target = join(process.env.PI_CODING_AGENT_DIR!, "permissions.toml");
      rmSync(target);
      mkdirSync(target);
      const prompt = harness.prompts[0];
      prompt.handleInput("\x1b[101;6u");
      await editorExited;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const settledBeforeDenial = settled;
      prompt.handleInput(CTRL_D);
      const result = await pending;
      assert.equal(settledBeforeDenial, false);
      assert.equal((result as { block: boolean }).block, true);
      assert.ok(
        messages.some(
          (message) =>
            message.includes("Could not save") && message.includes(target),
        ),
      );
    } finally {
      if (previousVisual === undefined) delete process.env.VISUAL;
      else process.env.VISUAL = previousVisual;
      harness.cleanup();
    }
  },
);

test(
  "user rule shortcuts authorize a plain review but only save subcommands for future calls",
  { timeout: 5000 },
  async () => {
    const harness = await steeringHarness();
    const saveUser = "\x1b[97;6u";
    try {
      const target = join(process.env.PI_CODING_AGENT_DIR!, "permissions.toml");
      let settled = false;
      const compound = harness
        .toolCall(
          {
            toolName: "bash",
            toolCallId: "save-for-future",
            input: { command: "echo future && echo unselected" },
          },
          promptingCtx(harness),
        )
        .then((result) => {
          settled = true;
          return result;
        });
      await harness.promptOpened[0];
      const subcommands = harness.prompts[0];
      try {
        for (const key of ["\x13", "2", saveUser]) subcommands.handleInput(key);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const policy = readFileSync(target, "utf8");
        assert.match(policy, /echo future/);
        assert.doesNotMatch(policy, /echo unselected/);
        assert.equal(settled, false);
      } finally {
        subcommands.handleInput(ESC);
        subcommands.handleInput(CTRL_D);
        await compound;
      }

      const plain = harness.toolCall(
        {
          toolName: "bash",
          toolCallId: "save-and-allow",
          input: { command: "echo current" },
        },
        promptingCtx(harness),
      );
      await harness.promptOpened[1];
      const current = harness.prompts[1];
      current.handleInput(saveUser);
      current.handleInput(CTRL_D);
      assert.equal(
        await plain,
        undefined,
        "a successful plain save authorizes this invocation",
      );
      assert.match(readFileSync(target, "utf8"), /echo current/);
    } finally {
      harness.cleanup();
    }
  },
);

test("allow-with-steering annotates the invocation-bound tool result", async () => {
  const harness = await steeringHarness();
  try {
    const pending = harness.toolCall(
      {
        toolName: "bash",
        toolCallId: "call_test_123",
        input: { command: "npm test" },
      },
      promptingCtx(harness),
    );
    await harness.promptOpened[0];
    assert.equal(harness.prompts.length, 1);

    for (const key of [TAB, ...typeText("only this once"), CTRL_Y])
      harness.prompts[0].handleInput(key);
    await pending;

    assert.deepEqual(
      harness.steerMessages,
      [],
      "allowed calls annotate the result; no floating steer message",
    );

    const annotated = harness.toolResult(
      {
        toolCallId: "call_test_123",
        content: [{ type: "text", text: "exit code: 0" }],
      },
      {},
    );
    const text = JSON.stringify(annotated);
    assert.match(
      text,
      /only this once/,
      "the tool result must carry the steering text",
    );
    assert.match(
      text,
      /<user-steering/,
      "the annotation must be marked as not part of the tool output",
    );

    const untouched = harness.toolResult(
      {
        toolCallId: "call_unrelated",
        content: [{ type: "text", text: "exit code: 0" }],
      },
      {},
    );
    assert.equal(
      untouched,
      undefined,
      "unsteered results pass through unmodified",
    );
  } finally {
    harness.cleanup();
  }
});

test("extra Escape presses stay in the Vim steering editor", async () => {
  const previousVim = process.env.PI_VIM_MODE;
  process.env.PI_VIM_MODE = "1";
  const harness = await steeringHarness();
  try {
    const pending = harness.toolCall(
      {
        toolName: "bash",
        toolCallId: "call_vim_escape",
        input: { command: "npm test" },
      },
      promptingCtx(harness),
    );
    await harness.promptOpened[0];
    assert.equal(harness.prompts.length, 1);

    for (const key of [TAB, ...typeText("keep this"), ESC, ESC, ESC])
      harness.prompts[0].handleInput(key);

    const raced = await Promise.race([
      pending.then((value) => ({ settled: true, value })),
      new Promise<{ settled: false }>((resolve) =>
        setImmediate(() => resolve({ settled: false })),
      ),
    ]);
    assert.deepEqual(raced, { settled: false });

    harness.prompts[0].handleInput(CTRL_Y);
    await pending;
    const kept = harness.toolResult(
      {
        toolCallId: "call_vim_escape",
        content: [{ type: "text", text: "exit code: 0" }],
      },
      {},
    );
    assert.match(JSON.stringify(kept), /keep this/);

    const left = harness.toolCall(
      {
        toolName: "bash",
        toolCallId: "call_vim_tab_exit",
        input: { command: "npm test" },
      },
      promptingCtx(harness),
    );
    await harness.promptOpened[1];
    assert.equal(harness.prompts.length, 2);
    for (const key of [TAB, ...typeText("keep this"), ESC, TAB, CTRL_Y])
      harness.prompts[1].handleInput(key);
    await left;
    const exited = harness.toolResult(
      {
        toolCallId: "call_vim_tab_exit",
        content: [{ type: "text", text: "exit code: 0" }],
      },
      {},
    );
    assert.equal(exited, undefined);
  } finally {
    if (previousVim === undefined) delete process.env.PI_VIM_MODE;
    else process.env.PI_VIM_MODE = previousVim;
    harness.cleanup();
  }
});

test(
  "parallel prompts never share steering context",
  { timeout: 5000 },
  async () => {
    const harness = await steeringHarness();
    try {
      const first = harness.toolCall(
        {
          toolName: "bash",
          toolCallId: "parallel-bash-test",
          input: { command: "npm test" },
        },
        promptingCtx(harness),
      );
      await harness.promptOpened[0];
      const second = harness.toolCall(
        {
          toolName: "bash",
          toolCallId: "parallel-bash-build",
          input: { command: "npm run build" },
        },
        promptingCtx(harness),
      );

      // The queue serializes prompts: only the first is presented so far.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(harness.prompts.length, 1);

      // Deny the first with steering; the reason embeds in ITS result only.
      for (const key of [TAB, ...typeText("not the test command"), CTRL_D])
        harness.prompts[0].handleInput(key);
      const firstResult = await first;

      // The second prompt is presented next, with pristine steering state.
      await harness.promptOpened[1];
      assert.equal(harness.prompts.length, 2);
      harness.prompts[1].handleInput(CTRL_D);
      const secondResult = await second;

      assert.deepEqual(firstResult, {
        block: true,
        reason: "User denied bash command. (reason: not the test command)",
      });
      assert.deepEqual(secondResult, {
        block: true,
        reason: "User denied bash command.",
      });
    } finally {
      harness.cleanup();
    }
  },
);
