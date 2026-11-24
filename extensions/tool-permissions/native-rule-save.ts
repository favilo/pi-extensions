import { NATIVE_CONTRACT_VERSION } from "./native-contract.ts";
import {
  requireNativePackage,
  resolveNativePackagePath,
} from "./native-package.ts";
import { nodeHost, type NativeNodeHost } from "./node-host.ts";

export const NATIVE_RULE_SAVE_NONCE = "tool-permissions-rule-save" as const;

export type RuleSaveRequest = {
  version: typeof NATIVE_CONTRACT_VERSION;
  operation: "rule_save";
  nonce: string;
  destination: string;
  scope: "user" | "project";
  tool: string;
  rule: Record<string, string>;
};

export type RuleSaveResult = {
  version: typeof NATIVE_CONTRACT_VERSION;
  operation: "rule_save";
  ok: boolean;
  nonce: string;
  allowed: boolean;
};

type NativeRuleSaveRequest = Omit<RuleSaveRequest, "scope" | "rule"> & {
  ruleJson: string;
};

type NativeRuleSave = {
  saveRule(request: NativeRuleSaveRequest, host: NativeNodeHost): unknown;
};

function isSavedRule(value: unknown, request: RuleSaveRequest): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (
    result.version === NATIVE_CONTRACT_VERSION &&
    result.operation === "rule_save" &&
    result.ok === true &&
    result.allowed === true &&
    result.nonce === request.nonce
  );
}

/** Ask WASM to save the approved rule to its policy file. */
export function savePermissionRule(request: RuleSaveRequest): RuleSaveResult {
  const failed: RuleSaveResult = {
    version: NATIVE_CONTRACT_VERSION,
    operation: "rule_save",
    ok: false,
    nonce: request.nonce,
    allowed: false,
  };
  if (
    request.version !== NATIVE_CONTRACT_VERSION ||
    request.operation !== "rule_save"
  ) {
    return failed;
  }
  const packagePath = resolveNativePackagePath();
  if (!packagePath) return failed;
  try {
    const native = requireNativePackage(packagePath) as Partial<NativeRuleSave>;
    if (typeof native.saveRule !== "function") return failed;
    const result = native.saveRule(
      {
        version: request.version,
        operation: request.operation,
        nonce: request.nonce,
        destination: request.destination,
        tool: request.tool,
        ruleJson: JSON.stringify(request.rule),
      },
      nodeHost,
    );
    return isSavedRule(result, request)
      ? { ...failed, ok: true, allowed: true }
      : failed;
  } catch {
    return failed;
  }
}
