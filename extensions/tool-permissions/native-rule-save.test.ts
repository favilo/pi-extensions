import "../test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parsePermissions } from "./config.ts";
import { NATIVE_CONTRACT_VERSION } from "./native-contract.ts";
import {
  bundledNativePackagePath,
  requireNativePackage,
} from "./native-package.ts";
import { nodeHost } from "./node-host.ts";
import {
  NATIVE_RULE_SAVE_NONCE,
  savePermissionRule,
} from "./native-rule-save.ts";

test("a successful WASM rule save commits the rule to the policy file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-wasm-rule-save-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destination = join(root, "permissions.toml");
  const rule = { path: "^/work/notes\\.txt$" };
  writeFileSync(destination, "[permissions]\n");
  const request = {
    version: NATIVE_CONTRACT_VERSION,
    operation: "rule_save",
    nonce: NATIVE_RULE_SAVE_NONCE,
    // Allows the pre-migration export to produce its patch without persisting it.
    source: "[permissions]\n",
    destination,
    tool: "read",
    ruleJson: JSON.stringify(rule),
  };
  const native = requireNativePackage(bundledNativePackagePath()) as {
    saveRule(
      input: typeof request,
      host: typeof nodeHost,
    ): ReturnType<typeof savePermissionRule>;
  };

  const result = native.saveRule(request, nodeHost);

  assert.equal(result.allowed, true);
  assert.deepEqual(
    parsePermissions(readFileSync(destination, "utf8")).read?.allow,
    [rule],
  );
});

test("a user save creates a missing policy file with the approved rule", () => {
  const destination = join(
    mkdtempSync(join(tmpdir(), "pi-wasm-rule-save-")),
    "permissions.toml",
  );
  const rule = { path: "^/work/notes\\.txt$" };

  const result = savePermissionRule({
    version: NATIVE_CONTRACT_VERSION,
    operation: "rule_save",
    nonce: NATIVE_RULE_SAVE_NONCE,
    destination,
    scope: "user",
    tool: "read",
    rule,
  });
  console.log(
    JSON.stringify({
      destination,
      rule,
      ok: result.ok,
      allowed: result.allowed,
    }),
  );

  assert.deepEqual(parsePermissions(readFileSync(destination, "utf8")).read, {
    allow: [rule],
    deny: [],
  });
  assert.equal(result.ok, true);
  assert.equal(result.allowed, true);
});

test("a project save patches the approved rule once", () => {
  const destination = join(
    mkdtempSync(join(tmpdir(), "pi-wasm-project-save-")),
    ".pi",
    "permissions.toml",
  );
  const rule = { path: "^/work/src$" };
  mkdirSync(join(destination, ".."), { recursive: true });
  writeFileSync(destination, "[permissions]\n");
  const before = readFileSync(destination, "utf8");

  const { allowed } = savePermissionRule({
    version: NATIVE_CONTRACT_VERSION,
    operation: "rule_save",
    nonce: NATIVE_RULE_SAVE_NONCE,
    destination,
    scope: "project",
    tool: "read",
    rule,
  });
  const after = readFileSync(destination, "utf8");
  const saved = parsePermissions(after).read;
  console.log(
    JSON.stringify({
      destination,
      rule,
      allowed,
      rules: saved?.allow.length ?? 0,
    }),
  );

  assert.equal(before !== after, true);
  assert.deepEqual(saved, { allow: [rule], deny: [] });
  assert.equal(allowed, true);
  assert.equal(parsePermissions(after).read?.allow.length, 1);
});

test("saving the same rule twice leaves one allow rule", () => {
  const destination = join(
    mkdtempSync(join(tmpdir(), "pi-wasm-rule-duplicate-")),
    "permissions.toml",
  );
  const rule = { path: "^/work/notes\\.txt$" };
  const existing = [
    "[permissions.read]",
    "deny = []",
    "",
    "[[permissions.read.allow]]",
    "path = '^/work/notes\\.txt$'",
    "",
  ].join("\n");
  writeFileSync(destination, existing);

  const result = savePermissionRule({
    version: NATIVE_CONTRACT_VERSION,
    operation: "rule_save",
    nonce: NATIVE_RULE_SAVE_NONCE,
    destination,
    scope: "user",
    tool: "read",
    rule,
  });
  const saved = parsePermissions(readFileSync(destination, "utf8")).read;
  console.log(
    JSON.stringify({
      destination,
      rule,
      allowed: result.allowed,
      rules: saved?.allow.length ?? 0,
    }),
  );

  assert.equal(result.ok, true);
  assert.equal(result.allowed, true);
  assert.deepEqual(saved, { allow: [rule], deny: [] });
});

test("saving the same rule fields in a different order leaves one allow rule", () => {
  const destination = join(
    mkdtempSync(join(tmpdir(), "pi-wasm-rule-order-")),
    "permissions.toml",
  );
  const rule = { command: "cat", path: "^/work/notes\\.txt$" };
  const existing = [
    "[permissions.read]",
    "deny = []",
    "",
    "[[permissions.read.allow]]",
    "path = '^/work/notes\\.txt$'",
    "command = 'cat'",
    "",
  ].join("\n");
  writeFileSync(destination, existing);

  const result = savePermissionRule({
    version: NATIVE_CONTRACT_VERSION,
    operation: "rule_save",
    nonce: NATIVE_RULE_SAVE_NONCE,
    destination,
    scope: "user",
    tool: "read",
    rule,
  });
  const saved = parsePermissions(readFileSync(destination, "utf8")).read;
  console.log(
    JSON.stringify({
      destination,
      rule,
      allowed: result.allowed,
      rules: saved?.allow.length ?? 0,
    }),
  );

  assert.equal(result.ok, true);
  assert.equal(result.allowed, true);
  assert.deepEqual(saved?.allow, [rule]);
});

test("a failed save keeps the previous file and does not allow", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-wasm-rule-fail-"));
  const destination = join(root, "permissions.toml");
  const original = "[permissions]\n";
  const rule = { path: "^/work/notes\\.txt$" };
  writeFileSync(destination, original);
  chmodSync(root, 0o555);

  try {
    const result = savePermissionRule({
      version: NATIVE_CONTRACT_VERSION,
      operation: "rule_save",
      nonce: NATIVE_RULE_SAVE_NONCE,
      destination,
      scope: "user",
      tool: "read",
      rule,
    });
    console.log(
      JSON.stringify({
        destination,
        rule,
        ok: result.ok,
        allowed: result.allowed,
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.allowed, false);
    assert.equal(readFileSync(destination, "utf8"), original);
  } finally {
    chmodSync(root, 0o755);
  }
});
