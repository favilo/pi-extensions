import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setNativePackagePathForTests } from "./native-package.ts";

/** Generic NodeHost capabilities required by native registration tests. */
export const NATIVE_NODE_HOST = {
  environment: {
    get(name: string): string | undefined {
      return process.env[name];
    },
    homedir: () => join(tmpdir(), "pi-fixture-home"),
  },
  time: {
    nowIso(): string {
      return new Date().toISOString();
    },
    parseIso: Date.parse,
  },
  fileSystem: {
    dirname,
    join,
    relative,
    tmpdir,
    mkdtemp: mkdtempSync,
    mkdir(): void {},
    appendFile(): void {},
    exists: () => false,
    link(): void {},
    readFile: () => "",
    readFileIfExists: () => undefined,
    writeFile(): void {},
    realpath: (path: string) => path,
    lstat: () => undefined,
    isDirectory: () => false,
    readdir: () => [],
    readlink: () => "",
    rename(): void {},
    rm(): void {},
    symlink(): void {},
    unlink(): void {},
  },
};

/** Minimal native package exports that register host callbacks through the bridge. */
export const NATIVE_REGISTRATION_STUB = `
exports.probe = (request) => ({
  version: 1,
  operation: request.operation,
  ok: true,
  nonce: request.nonce,
});
exports.registerToolPermissionsCallbacks = (request, pi, bridge) => {
  pi.on("session_start", () => undefined);
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "subagent" || event.toolName === "subagent-tool-request") {
      return typeof bridge.authorizeSubagentCall === "function"
        ? bridge.authorizeSubagentCall(event, ctx)
        : { block: true, reason: "Subagent authorization is unavailable." };
    }
    return bridge.authorizeToolCall?.(event, ctx);
  });
  pi.on("tool_result", () => undefined);
  pi.on("session_shutdown", (event, ctx) =>
    bridge.handleSessionShutdown?.(event, ctx),
  );
  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("permissions", {
      description: "Edit user or local tool permissions",
      handler: () => {},
    });
  }
  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer(
      "permission-preview",
      () => undefined,
    );
  }
  return {
    version: 1,
    operation: "register_callbacks",
    ok: true,
    nonce: request.nonce,
    registrations: [
      "session_start",
      "tool_call",
      "tool_result",
      "session_shutdown",
      "command:permissions",
      "entry_renderer:permission-preview",
    ],
  };
};
`;

export function withNativeHostPackage(
  extraSource: string,
  run: (packagePath: string) => void | Promise<void>,
): Promise<void> | void {
  const previousPackage = process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
  const previousDisable = process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const directory = mkdtempSync(
    join(tmpdir(), "tool-permissions-native-host-"),
  );
  const packagePath = join(directory, "index.cjs");
  writeFileSync(packagePath, `${NATIVE_REGISTRATION_STUB}\n${extraSource}\n`);
  process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = "1";
  delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
  const restore = setNativePackagePathForTests(packagePath);
  const finish = () => {
    restore();
    if (previousPackage === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_PACKAGE = previousPackage;
    if (previousDisable === undefined)
      delete process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE;
    else process.env.PI_TOOL_PERMISSIONS_NATIVE_DISABLE = previousDisable;
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    const result = run(packagePath);
    if (result && typeof (result as Promise<void>).then === "function") {
      return (result as Promise<void>).finally(finish);
    }
    finish();
  } catch (error) {
    finish();
    throw error;
  }
}

/** Capture process.exit so fatal native-load crashes are testable. */
export function withCapturedProcessExit(run: () => void): {
  exitCode: number | undefined;
  error: Error | undefined;
} {
  const previousExit = process.exit;
  let exitCode: number | undefined;
  let error: Error | undefined;
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`process.exit(${exitCode})`);
  }) as typeof process.exit;
  try {
    run();
  } catch (caught) {
    error = caught instanceof Error ? caught : new Error(String(caught));
  } finally {
    process.exit = previousExit;
  }
  return { exitCode, error };
}

/** Minimal ExtensionAPI surface that satisfies native registration. */
export function createTestExtensionHost(options?: {
  on?: (event: string, handler: (...args: never[]) => unknown) => void;
  getAllTools?: () => Array<{ name: string }>;
}) {
  return {
    registerCommand() {},
    registerEntryRenderer() {},
    on(event: string, handler: (...args: never[]) => unknown) {
      options?.on?.(event, handler);
    },
    getAllTools: options?.getAllTools ?? (() => []),
  };
}
