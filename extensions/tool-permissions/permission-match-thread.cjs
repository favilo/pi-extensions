const { parentPort, workerData } = require("node:worker_threads");

// Select the workspace's bundled WASM, not a native addon supplied by the environment.
delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
process.env.NAPI_RS_WASI_FLAVOR = "wasm32-wasi";
const {
  evaluatePermissionPolicyInWorker,
  evaluateScopedPoliciesInWorker,
  matchPermissionPatternInWorker,
} = require("../../native/generated/index.js");

function evaluate(job) {
  switch (job.kind) {
    case "scoped_policy":
      return evaluateScopedPoliciesInWorker(job.sources, job.tool, job.input);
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
