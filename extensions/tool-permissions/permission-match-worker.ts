import { Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";

export type PermissionMatch = "match" | "no_match" | "invalid_pattern";

export type PermissionMatchOptions = {
  timeoutMs: number;
  signal?: AbortSignal;
};

export class PermissionMatchError extends Error {
  constructor(readonly kind: "timeout" | "cancelled" | "worker_failure") {
    super(`Permission match failed: ${kind}`);
    this.name = "PermissionMatchError";
  }
}

export type PermissionPolicyDecision =
  | "allow"
  | "deny"
  | "ask"
  | "invalid_policy";

export type PermissionPolicyRequest = {
  source: string;
  tool: string;
  input: unknown;
};

export async function evaluatePermissionPolicy(
  _request: PermissionPolicyRequest,
  _options: PermissionMatchOptions,
): Promise<PermissionPolicyDecision> {
  throw new PermissionMatchError("worker_failure");
}

export async function matchPermissionPattern(
  pattern: string,
  subject: string,
  { timeoutMs, signal }: PermissionMatchOptions,
): Promise<PermissionMatch> {
  if (signal?.aborted) throw new PermissionMatchError("cancelled");
  if (!(timeoutMs >= 1 && timeoutMs <= 2_147_483_647)) {
    throw new PermissionMatchError("timeout");
  }
  const deadline = performance.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(
        new URL("./permission-match-thread.cjs", import.meta.url),
        {
          workerData: { pattern, subject },
          execArgv: [],
        },
      );
    } catch {
      reject(new PermissionMatchError("worker_failure"));
      return;
    }
    let settled = false;
    const finish = (result: PermissionMatch | PermissionMatchError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      void worker.terminate().catch(() => {});
      if (result instanceof PermissionMatchError) reject(result);
      else resolve(result);
    };
    const abort = () => finish(new PermissionMatchError("cancelled"));
    const timeout = () => finish(new PermissionMatchError("timeout"));
    const failed = () => finish(new PermissionMatchError("worker_failure"));
    const timer = setTimeout(
      timeout,
      Math.max(0, deadline - performance.now()),
    );
    worker.on("error", failed);
    worker.once("exit", failed);
    worker.once("message", (result: unknown) => {
      if (signal?.aborted) return abort();
      if (performance.now() >= deadline) return timeout();
      if (
        result === "match" ||
        result === "no_match" ||
        result === "invalid_pattern"
      ) {
        finish(result);
      } else {
        failed();
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
