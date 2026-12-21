import "../test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { nodeHost } from "./node-host.ts";
import { registerNativeToolPermissionsCallbacks } from "./native-registration-loader.ts";

for (const hasUI of [false, true]) {
  test(`Pi SDK ${hasUI ? "confirmation UI" : "headless"} with no explicit mode stays native`, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-wasm-sdk-context-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const manager = SessionManager.inMemory(cwd);
    const contexts: unknown[] = [];
    const setupErrors: string[] = [];
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        (pi) => {
          pi.on("tool_call", (_event, ctx) => {
            contexts.push({
              mode: ctx.mode,
              hasUI: ctx.hasUI,
              managerId: ctx.sessionManager.getSessionId(),
            });
          });
          const registration = registerNativeToolPermissionsCallbacks(
            pi,
            {
              projectConfig: {
                agentDir: () => cwd,
                configDirName: ".pi",
                trustEntry: () => null,
              },
              // No TypeScript compatibility authorizer. The rich presenter must
              // not be used for a host that only binds confirmation UI.
              async presentPermissionReview() {
                assert.fail("unexpected rich presenter");
              },
            },
            {
              ...nodeHost,
              environment: { get: () => undefined, homedir: () => cwd },
            },
          );
          if (registration.mode === "unavailable")
            setupErrors.push(registration.reason);
        },
      ],
    });
    await loader.reload();
    assert.deepEqual(setupErrors, []);
    const { session } = await createAgentSession({
      cwd,
      noTools: "all",
      resourceLoader: loader,
      sessionManager: manager,
    });
    try {
      const errors: string[] = [];
      session.extensionRunner.onError((error) => errors.push(error.error));
      const confirmations: string[] = [];
      await session.bindExtensions(
        hasUI
          ? {
              uiContext: {
                ...session.extensionRunner.getUIContext(),
                async confirm(title) {
                  confirmations.push(title);
                  return false;
                },
              },
            }
          : {},
      );
      const result = await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: "bash",
        toolCallId: "sdk-context-bash",
        input: { command: "printf context-probe" },
      });
      assert.deepEqual(errors, []);
      const managerId = manager.getSessionId();
      assert.notEqual(managerId, "");
      assert.deepEqual(contexts, [{ mode: "print", hasUI, managerId }]);
      assert.deepEqual(confirmations, hasUI ? ["Allow bash command?"] : []);
      assert.equal(result?.block, true);
      assert.match(
        result?.reason ?? "",
        hasUI
          ? /^User denied bash command[.]$/
          : /requires explicit interactive permission/,
      );
    } finally {
      session.dispose();
    }
  });
}
