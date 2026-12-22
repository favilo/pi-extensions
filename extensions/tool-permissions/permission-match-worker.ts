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

export class WorkerAdmission {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  constructor(
    private readonly maxActive: number,
    private readonly maxWaiting: number,
  ) {
    if (
      !Number.isSafeInteger(maxActive) ||
      maxActive < 1 ||
      !Number.isSafeInteger(maxWaiting) ||
      maxWaiting < 0
    ) {
      throw new RangeError("Invalid permission worker capacity");
    }
  }

  async acquire(deadline: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new PermissionMatchError("cancelled");
    if (deadline <= performance.now())
      throw new PermissionMatchError("timeout");
    if (this.active < this.maxActive) return this.reserve();
    if (this.waiting.size >= this.maxWaiting)
      throw new PermissionMatchError("worker_failure");
    return new Promise((resolve, reject) => {
      const forget = () => {
        this.waiting.delete(grant);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        forget();
        reject(new PermissionMatchError("cancelled"));
      };
      const timeout = () => {
        forget();
        reject(new PermissionMatchError("timeout"));
      };
      const grant = () => {
        if (signal?.aborted) return abort();
        if (deadline <= performance.now()) return timeout();
        forget();
        resolve(this.reserve());
      };
      const timer = setTimeout(
        timeout,
        Math.ceil(deadline - performance.now()),
      );
      this.waiting.add(grant);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  private reserve(): () => void {
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      while (this.active < this.maxActive) {
        const next = this.waiting.values().next().value;
        if (!next) break;
        next();
      }
    };
  }
}

const admission = new WorkerAdmission(4, 64);

export type PermissionPolicyDecision =
  "allow" | "deny" | "ask" | "invalid_policy";

export type PermissionPolicyRequest = {
  source: string;
  tool: string;
  input: unknown;
};

export type ScopedPolicyRequest = {
  sources: { source?: string }[];
  tool: string;
  input: unknown;
};

export type PolicyBatchRequest = Omit<ScopedPolicyRequest, "input"> & {
  inputs: unknown[];
  commands?: string[];
};

export type ScopedPolicyOutcome =
  | {
      kind: "decision";
      decision: "allow" | "deny" | "ask";
      scopeIndex?: number;
    }
  | { kind: "diagnostic"; index: number };

export async function evaluateScopedPolicies(
  { input, ...scope }: ScopedPolicyRequest,
  options: PermissionMatchOptions,
): Promise<ScopedPolicyOutcome> {
  const [outcome] = await evaluatePolicyBatch(
    { ...scope, inputs: [input] },
    options,
  );
  if (!outcome) throw new PermissionMatchError("worker_failure");
  return outcome;
}

export function evaluatePolicyBatch(
  request: PolicyBatchRequest,
  options: PermissionMatchOptions,
): Promise<ScopedPolicyOutcome[]> {
  return runWorker(
    { ...request, kind: "scoped_policy" },
    options,
    (value): value is ScopedPolicyOutcome[] =>
      Array.isArray(value) &&
      value.length ===
        request.inputs.length + (request.commands?.length ?? 0) &&
      value.every(isScopedOutcome),
  );
}

function isScopedOutcome(value: unknown): value is ScopedPolicyOutcome {
  if (typeof value !== "object" || value === null || !("kind" in value))
    return false;
  if (value.kind === "decision" && "decision" in value) {
    if (value.decision === "ask")
      return !("scopeIndex" in value) || value.scopeIndex === undefined;
    return (
      (value.decision === "allow" || value.decision === "deny") &&
      "scopeIndex" in value &&
      isIndex(value.scopeIndex)
    );
  }
  return (
    value.kind === "diagnostic" && "index" in value && isIndex(value.index)
  );
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

type MatchJob =
  | { kind: "pattern"; pattern: string; subject: string }
  | ({ kind: "policy" } & PermissionPolicyRequest)
  | ({ kind: "scoped_policy" } & PolicyBatchRequest);

export function evaluatePermissionPolicy(
  request: PermissionPolicyRequest,
  options: PermissionMatchOptions,
): Promise<PermissionPolicyDecision> {
  return runWorker(
    { ...request, kind: "policy" },
    options,
    (value): value is PermissionPolicyDecision =>
      value === "allow" ||
      value === "deny" ||
      value === "ask" ||
      value === "invalid_policy",
  );
}

export function matchPermissionPattern(
  pattern: string,
  subject: string,
  options: PermissionMatchOptions,
): Promise<PermissionMatch> {
  return runWorker(
    { kind: "pattern", pattern, subject },
    options,
    (value): value is PermissionMatch =>
      value === "match" || value === "no_match" || value === "invalid_pattern",
  );
}

async function runWorker<T>(
  job: MatchJob,
  { timeoutMs, signal }: PermissionMatchOptions,
  isResult: (value: unknown) => value is T,
): Promise<T> {
  if (signal?.aborted) throw new PermissionMatchError("cancelled");
  if (!(timeoutMs >= 1 && timeoutMs <= 2_147_483_647)) {
    throw new PermissionMatchError("timeout");
  }
  const deadline = performance.now() + timeoutMs;
  const release = await admission.acquire(deadline, signal);
  if (signal?.aborted || performance.now() >= deadline) {
    release();
    throw new PermissionMatchError(signal?.aborted ? "cancelled" : "timeout");
  }
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(
        new URL("./permission-match-thread.cjs", import.meta.url),
        {
          workerData: job,
          execArgv: [],
        },
      );
    } catch {
      release();
      reject(new PermissionMatchError("worker_failure"));
      return;
    }
    let settled = false;
    const finish = (result: T | PermissionMatchError) => {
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
      Math.max(0, Math.ceil(deadline - performance.now())),
    );
    worker.on("error", failed);
    worker.once("exit", () => {
      // A cancelled job still occupies its slot until the thread has stopped.
      release();
      failed();
    });
    worker.once("message", (result: unknown) => {
      if (signal?.aborted) return abort();
      if (performance.now() >= deadline) return timeout();
      if (isResult(result)) {
        finish(result);
      } else {
        failed();
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
