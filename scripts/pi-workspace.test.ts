import "../extensions/test-support/forbid-fetch.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("./pi-workspace.sh", import.meta.url));

test("prepare-only mode leaves a complete overlay for its caller to clean up", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-workspace-prepare-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  const workspace = join(root, "workspace");
  mkdirSync(agent);
  mkdirSync(workspace);
  writeFileSync(join(agent, "settings.json"), "{}");
  writeFileSync(join(workspace, "package.json"), '{"name":"pi-extensions"}');

  const overlay = execFileSync("bash", [launcher], {
    cwd: workspace,
    env: {
      ...process.env,
      TMPDIR: root,
      PI_CODING_AGENT_DIR: agent,
      PI_EXTENSIONS_PREPARE_ONLY: "1",
    },
    encoding: "utf8",
  }).trim();

  assert.deepEqual(
    JSON.parse(readFileSync(join(overlay, "settings.json"), "utf8")),
    {
      packages: [realpathSync(workspace)],
    },
  );
});

test(
  "workspace Pi keeps relative local packages and their filters",
  { skip: process.platform === "win32" },
  (t) => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "pi-workspace-test-")),
    );
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const agent = join(root, "agent");
    const workspace = join(root, "workspace");
    const bin = join(root, "bin");
    const accountSwitcher = join(root, "account-switcher");
    const filtered = join(root, "filtered");
    const original = join(root, "original");
    for (const path of [
      agent,
      workspace,
      bin,
      accountSwitcher,
      filtered,
      original,
    ])
      mkdirSync(path);
    for (const path of [workspace, original]) {
      writeFileSync(
        join(path, "package.json"),
        JSON.stringify({ name: "pi-extensions" }),
      );
    }
    const filters = { extensions: ["account.ts"] };
    writeFileSync(
      join(agent, "settings.json"),
      JSON.stringify({
        packages: [
          "../account-switcher",
          { source: "../filtered", ...filters },
          "../original",
          "npm:example",
          "git:https://example.test/repo",
        ],
      }),
    );
    writeFileSync(
      join(bin, "pi"),
      '#!/usr/bin/env bash\njq -c .packages "$PI_CODING_AGENT_DIR/settings.json"\n',
      { mode: 0o700 },
    );
    const actual = execFileSync("bash", [launcher], {
      cwd: workspace,
      env: {
        ...process.env,
        TMPDIR: root,
        PI_CODING_AGENT_DIR: agent,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
      },
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(actual), [
      accountSwitcher,
      { source: filtered, ...filters },
      workspace,
      "npm:example",
      "git:https://example.test/repo",
    ]);
  },
);
