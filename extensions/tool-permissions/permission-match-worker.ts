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

export async function matchPermissionPattern(
  _pattern: string,
  _subject: string,
  _options: PermissionMatchOptions,
): Promise<PermissionMatch> {
  throw new PermissionMatchError("worker_failure");
}
