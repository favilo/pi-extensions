const { parentPort, workerData } = require("node:worker_threads");

// Select the workspace's bundled WASM, not a native addon supplied by the environment.
delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
process.env.NAPI_RS_WASI_FLAVOR = "wasm32-wasi";
const {
  evaluatePermissionPolicyInWorker,
  evaluateScopedPoliciesInWorker,
  matchPermissionPatternInWorker,
} = require("../../native/generated/index.js");

function plainTables(value) {
  if (Array.isArray(value)) return value.map(plainTables);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, plainTables(entry)]),
  );
}

function projectLegacyPolicy(source) {
  const { parse, stringify, TomlError } = require("smol-toml");
  let root;
  try {
    root = parse(source);
  } catch (error) {
    if (error instanceof TomlError) return undefined;
    throw error;
  }
  // The compatibility decoder ignores all top-level metadata and treats dates
  // as tables with no enumerable entries. No regex is compiled in this adapter.
  return Object.hasOwn(root, "permissions")
    ? stringify({ permissions: plainTables(root.permissions) })
    : "";
}

function evaluate(job) {
  switch (job.kind) {
    case "scoped_policy":
      return evaluateScopedPoliciesInWorker(
        job.sources,
        job.tool,
        [
          ...job.inputs,
          ...(job.commands ?? []).map((command) => ({ command })),
        ],
        projectLegacyPolicy,
      );
    case "policy":
      return evaluatePermissionPolicyInWorker(job.source, job.tool, job.input);
    case "pattern":
      return matchPermissionPatternInWorker(job.pattern, job.subject);
    default:
      throw new Error("Invalid permission worker job");
  }
}

try {
  parentPort.postMessage(evaluate(workerData));
} catch (error) {
  if (workerData.kind === "scoped_policy" || error?.code !== "InvalidArg")
    throw error;
  parentPort.postMessage(
    workerData.kind === "policy" ? "invalid_policy" : "invalid_pattern",
  );
}
