import "../test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CONFIG_DIR_NAME,
  ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import toolPermissionPolicy from "./index.ts";

test(
  "the WASM permissions command edits user and trusted local policies, but not untrusted policies",
  { timeout: 5000, skip: process.platform === "win32" },
  async (t) => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "pi-permissions-editor-")),
    );
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const agent = join(root, "agent");
    const project = join(root, "project");
    mkdirSync(project);
    const editor = join(root, "editor");
    writeFileSync(editor, '#!/bin/sh\nprintf "# edited\\n" >> "$1"\n', {
      mode: 0o700,
    });
    const oldAgent = process.env.PI_CODING_AGENT_DIR;
    const oldVisual = process.env.VISUAL;
    process.env.PI_CODING_AGENT_DIR = agent;
    process.env.VISUAL = editor;
    t.after(() => {
      if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgent;
      if (oldVisual === undefined) delete process.env.VISUAL;
      else process.env.VISUAL = oldVisual;
    });
    type Handler = (args: string, context: unknown) => unknown;
    const commands = new Map<string, Handler>();
    toolPermissionPolicy({
      on() {},
      registerEntryRenderer() {},
      registerCommand(name: string, options: { handler: Handler }) {
        commands.set(name, options.handler);
      },
    } as never);
    const command = commands.get("permissions");
    assert.ok(command);
    const terminalEvents: string[] = [];
    const notices: string[] = [];
    const tui = {
      stop() {
        terminalEvents.push("stop");
      },
      start() {
        terminalEvents.push("start");
      },
      requestRender() {
        terminalEvents.push("render");
      },
    };
    const context = {
      cwd: project,
      mode: "tui",
      hasUI: true,
      ui: {
        confirm() {
          return Promise.resolve(false);
        },
        getEditorComponent() {
          return undefined;
        },
        notify(message: string) {
          notices.push(message);
        },
        custom(
          factory: (
            terminal: typeof tui,
            theme: unknown,
            keys: unknown,
            done: () => void,
          ) => unknown,
        ) {
          return new Promise<void>((done) => {
            factory(tui, {}, {}, done);
          });
        },
      },
    };
    const local = join(project, CONFIG_DIR_NAME, "permissions.toml");
    await command("local extra", context);
    await command("local", context);
    assert.equal(existsSync(local), false);
    assert.deepEqual(terminalEvents, []);
    await command("", context);
    assert.equal(
      readFileSync(join(agent, "permissions.toml"), "utf8"),
      "# edited\n",
    );
    new ProjectTrustStore(agent).set(project, true);
    await command("local", context);
    assert.equal(readFileSync(local, "utf8"), "# edited\n");
    assert.deepEqual(terminalEvents, [
      "stop",
      "start",
      "render",
      "stop",
      "start",
      "render",
    ]);
    writeFileSync(editor, "#!/bin/sh\nexit 1\n");
    await command("user", context);
    assert.deepEqual(terminalEvents.slice(-3), ["stop", "start", "render"]);
    const user = join(agent, "permissions.toml");
    assert.equal(readFileSync(user, "utf8"), "# edited\n");
    assert.deepEqual(notices, [
      "Usage: /permissions [user|local]",
      "Local permissions cannot be edited because this directory is not trusted.",
      `Editor exited without saving ${user}.`,
    ]);
  },
);
