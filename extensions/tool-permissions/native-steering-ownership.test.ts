import "../test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { NATIVE_CONTRACT_VERSION } from "./native-contract.ts";
import { NATIVE_NODE_HOST } from "./native-host-test-support.ts";

test("Rust annotates the matching result once without calling a legacy result callback", async () => {
  const native = createRequire(import.meta.url)(
    "../../native/generated/index.js",
  );
  const handlers = new Map<
    string,
    (event: unknown, context: unknown) => unknown
  >();
  const cleaned: string[] = [];
  const bridge = {
    authorizeToolCall: () => undefined,
    handleToolResult: (event: unknown) => {
      const id = (event as { toolCallId: string }).toolCallId;
      cleaned.push(id);
      return id === "legacy"
        ? { content: [{ type: "text", text: "legacy annotation" }] }
        : undefined;
    },
    recordSteering: (_id: string, _text: string): boolean => false,
    discardSteering: (_id: string): boolean => false,
  };
  native.registerToolPermissionsCallbacks(
    {
      version: NATIVE_CONTRACT_VERSION,
      operation: "register_callbacks",
      nonce: "steering-ownership",
    },
    {
      on(name: string, handler: (event: unknown, context: unknown) => unknown) {
        handlers.set(name, handler);
      },
      registerCommand() {},
      registerEntryRenderer() {},
    },
    bridge,
    NATIVE_NODE_HOST,
  );
  assert.equal(
    await handlers.get("tool_result")!(
      { toolCallId: "legacy", content: [] },
      {},
    ),
    undefined,
    "unsteered results must not be rewritten by the old callback",
  );
  assert.equal(bridge.recordSteering("first", "review this"), true);
  const result = await handlers.get("tool_result")!(
    { toolCallId: "first", content: [] },
    {},
  );
  assert.deepEqual(cleaned, [], "Rust must not call the old result callback");
  assert.deepEqual(result, {
    content: [
      {
        type: "text",
        text: '\n\n<user-steering source="permission-prompt">\nreview this\n</user-steering>',
      },
    ],
  });
  assert.equal(
    await handlers.get("tool_result")!(
      { toolCallId: "first", content: [] },
      {},
    ),
    undefined,
  );
  assert.equal(bridge.recordSteering("cancelled", "do not deliver"), true);
  assert.equal(bridge.discardSteering("cancelled"), true);
  assert.equal(
    await handlers.get("tool_result")!(
      { toolCallId: "cancelled", content: [] },
      {},
    ),
    undefined,
  );
  assert.equal(bridge.recordSteering("pending", "never deliver"), true);
  await handlers.get("session_shutdown")!({}, {});
  assert.equal(bridge.recordSteering("late", "ignore"), false);
  assert.equal(
    await handlers.get("tool_result")!(
      { toolCallId: "pending", content: [] },
      {},
    ),
    undefined,
  );
});
