import "../test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  evaluatePermissionPolicy,
  evaluateScopedPolicies,
  matchPermissionPattern,
  PermissionMatchError,
  WorkerAdmission,
} from "./permission-match-worker.ts";

const budget = { timeoutMs: 5_000 };

const policy = {
  source: String.raw`
[permissions.fixture]
deny = [{ 'nested.query' = '^..$' }]
allow = [{}]
`,
  tool: "fixture",
};

test("policy deadline fails before a deny can fall through to an allow", async () => {
  const astral = { ...policy, input: { nested: { query: "😀" } } };
  await assertMatchFailure(
    evaluatePermissionPolicy(astral, { timeoutMs: 1 }),
    "timeout",
  );
  assert.equal(await evaluatePermissionPolicy(astral, budget), "deny");
  const scalar = { ...policy, input: { nested: { query: "a" } } };
  assert.equal(await evaluatePermissionPolicy(scalar, budget), "allow");
});

test("one policy worker skips Ask, stops at a decisive scope, and identifies reached diagnostics", async () => {
  const initial = { tool: "fixture", input: { nested: { query: "😀" } } };
  const ask = { source: "[permissions.fixture]" };
  const deny = { source: policy.source };
  const malformed = { source: "[permissions.fixture" };
  for (const diagnostic of [malformed, {}]) {
    assert.deepEqual(
      await evaluateScopedPolicies(
        { ...initial, sources: [ask, deny, diagnostic] },
        budget,
      ),
      { kind: "decision", decision: "deny", scopeIndex: 1 },
    );
    assert.deepEqual(
      await evaluateScopedPolicies(
        { ...initial, sources: [ask, diagnostic, deny] },
        budget,
      ),
      { kind: "diagnostic", index: 1 },
    );
  }
  await assertMatchFailure(
    evaluateScopedPolicies(
      { ...initial, sources: [ask, deny] },
      { timeoutMs: 1 },
    ),
    "timeout",
  );
});

test("legacy TOML metadata cannot hide a deny from regress", async () => {
  for (const metadata of ["1e9999", "1900-02-29"]) {
    const outcome = await evaluateScopedPolicies(
      {
        sources: [
          { source: `metadata = ${metadata}\n${policy.source}` },
          { source: "[permissions.fixture]\nallow = [{}]\n" },
        ],
        tool: "fixture",
        input: { nested: { query: "😀" } },
      },
      budget,
    );
    assert.deepEqual(
      outcome,
      { kind: "decision", decision: "deny", scopeIndex: 0 },
      metadata,
    );
  }
});

async function assertMatchFailure(
  result: Promise<unknown>,
  kind: PermissionMatchError["kind"],
): Promise<void> {
  await assert.rejects(result, (error: unknown) => {
    return error instanceof PermissionMatchError && error.kind === kind;
  });
}

test("worker admission bounds the queue and consumes the caller's deadline", async () => {
  const admission = new WorkerAdmission(1, 1);
  const deadline = () => performance.now() + 5_000;
  const release = await admission.acquire(deadline());
  try {
    const expiresInQueue = admission.acquire(performance.now() + 100);
    await Promise.all([
      assertMatchFailure(expiresInQueue, "timeout"),
      assertMatchFailure(admission.acquire(deadline()), "worker_failure"),
    ]);
    const abort = new AbortController();
    const cancelled = assertMatchFailure(
      admission.acquire(deadline(), abort.signal),
      "cancelled",
    );
    abort.abort();
    await cancelled;
  } finally {
    release();
  }
  const next = await admission.acquire(deadline());
  next();
});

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
