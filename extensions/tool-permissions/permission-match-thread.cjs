const { parentPort, workerData } = require("node:worker_threads");

// Select the workspace's bundled WASM, not a native addon supplied by the environment.
delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
process.env.NAPI_RS_WASI_FLAVOR = "wasm32-wasi";
const { matchPermissionPatternInWorker } = require("../../native/generated/index.js");

const { pattern, subject } = workerData;
try {
  parentPort.postMessage(matchPermissionPatternInWorker(pattern, subject));
} catch (error) {
  if (error?.code !== "InvalidArg") throw error;
  parentPort.postMessage("invalid_pattern");
}
