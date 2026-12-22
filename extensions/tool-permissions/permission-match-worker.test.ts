import "../test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  matchPermissionPattern,
  PermissionMatchError,
} from "./permission-match-worker.ts";

const budget = { timeoutMs: 5_000 };

async function assertMatchFailure(
  result: Promise<unknown>,
  kind: PermissionMatchError["kind"],
): Promise<void> {
  await assert.rejects(result, (error: unknown) => {
    return error instanceof PermissionMatchError && error.kind === kind;
  });
}

test("the isolated bundled matcher preserves ECMAScript code-unit semantics", async () => {
  assert.equal(await matchPermissionPattern("^..$", "😀", budget), "match");
  assert.equal(await matchPermissionPattern("^.$", "😀", budget), "no_match");
  assert.equal(
    await matchPermissionPattern("[", "x", budget),
    "invalid_pattern",
  );
});

test(
  "deadline or abort cannot return a non-match or poison the next request",
  { timeout: 8_000 },
  async () => {
    await assertMatchFailure(
      matchPermissionPattern("^a$", "a", { timeoutMs: 1 }),
      "timeout",
    );
    const controller = new AbortController();
    const pending = matchPermissionPattern("^a$", "a", {
      ...budget,
      signal: controller.signal,
    });
    controller.abort();
    await assertMatchFailure(pending, "cancelled");
    assert.equal(await matchPermissionPattern("^a$", "a", budget), "match");
  },
);
