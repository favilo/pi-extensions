import type {
  ExtensionAPI,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { NativeNodeHost } from "./node-host.ts";
import type { PermissionContext, PermissionResult } from "./index.ts";
import type { PromptInteraction } from "./native-prompt-queue.ts";
import type { NativeProjectConfig } from "./pi-project-config.ts";
import {
  createNativeProbeRequest,
  decodeNativeProbeResponse,
  NATIVE_CONTRACT_VERSION,
  NATIVE_REGISTRATION_NONCE,
  type NativeOperation,
} from "./native-contract.ts";
import {
  requireNativePackage,
  resolveNativePackagePath,
} from "./native-package.ts";

export type NativeRegistrationResult =
  | { mode: "native"; registrations: string[] }
  | { mode: "unavailable"; reason: string };

type NativeRegistrationHost = Pick<
  ExtensionAPI,
  "on" | "registerCommand" | "registerEntryRenderer"
>;

type NativePathReviewTool = "read" | "grep" | "find" | "ls" | "write" | "edit";

type NativeDestinationReview = {
  toolCallId: string;
  cwd: string;
  path: string;
  title: string;
  stickyHeader?: string;
  toolName?: NativePathReviewTool;
  inputJson?: string;
  body: string;
  previewText?: string;
  suggestedPattern: string;
};

type NativePolicyWarning = {
  toolCallId: string;
  cwd: string;
  path: string;
  title: string;
  body: string;
  diagnostic: string;
  toolName?: NativePathReviewTool;
};

type NativeBashReview = {
  toolCallId: string;
  cwd: string;
  command: string;
  title: string;
  body: string;
  inputJson: string;
  suggestedPattern: string;
  subcommands: string[];
};

type NativeCustomReview = {
  toolCallId: string;
  cwd: string;
  customTool: string;
  title: string;
  body: string;
  inputJson?: string;
  ruleDraft?: Record<string, string>;
};

type NativeActivatedReview = {
  title: string;
  body: string;
  toolCallId?: string;
  stickyHeader?: string;
  previewText?: string;
};

export type NativePermissionReview =
  | { kind: "activated"; review: NativeActivatedReview }
  | { kind: "destination"; review: NativeDestinationReview }
  | { kind: "policy_warning"; review: NativePolicyWarning }
  | { kind: "bash"; review: NativeBashReview }
  | { kind: "custom"; review: NativeCustomReview };

export type NativeReviewActivation = {
  signal: AbortSignal;
  interaction: PromptInteraction;
  placePreview(host: {
    ui?: Pick<PermissionContext["ui"], "getToolsExpanded" | "setToolsExpanded">;
    canPublish: boolean;
    showInline?(): (() => void) | undefined;
    showPlaceholder?(): (() => void) | undefined;
  }):
    | { kind: "pinned" | "transcript"; reviewId: number }
    | { kind: "inline" | "prompt" };
};

/** The activated presenter reports intent; Rust verifies saves and settles the review. */
export type NativeReviewIntent = Pick<
  PermissionResult,
  "decision" | "steering"
>;

export type NativeRegistrationBridge = {
  recordSteering?(toolCallId: string, steering: string): boolean;
  discardSteering?(toolCallId: string): boolean;
  /** Temporary fallback for non-subagent calls Rust cannot settle. */
  authorizeToolCall?(event: unknown, context: unknown): unknown;
  /** Existing launch and child-bridge authorization, retained until e24. */
  authorizeSubagentCall?(
    event: ToolCallEvent,
    context: PermissionContext,
  ): unknown;
  /** Pi's edit engine without writing to disk. A string is the engine error. */
  editPreflight?(
    path: string,
    edits: import("./edit-preflight.ts").EditPair[],
  ): Promise<import("./edit-preflight.ts").EditDryRun>;
  /** Pi’s diff formatting primitives; Rust decides what to review or deny. */
  diffPreview?: {
    generate(before: string, after: string, contextLines: number): string;
    render(diff: string, path: string): string;
  };
  /** An activation carries the Rust-owned interaction and preview registration. */
  presentPermissionReview?(
    review: NativePermissionReview,
    context: PermissionContext,
    activation?: NativeReviewActivation,
  ): Promise<NativeReviewIntent | PermissionResult>;
  trackPermissionPreview?(
    toolCallId: string,
    review: PromptInteraction,
  ): number | null;
  textRenderer?: { renderText(text: string, width: number): string[] };
  /** Launch an external editor with the Pi TUI suspended and terminal inherited. */
  launchExternalEditor?(tui: unknown, path: string): Promise<boolean>;
  projectConfig?: NativeProjectConfig;
};

type NativeRegistrationModule = {
  probe(request: ReturnType<typeof createNativeProbeRequest>): unknown;
  registerToolPermissionsCallbacks(
    request: {
      version: typeof NATIVE_CONTRACT_VERSION;
      operation: NativeOperation;
      nonce: typeof NATIVE_REGISTRATION_NONCE;
    },
    pi: NativeRegistrationHost,
    bridge?: NativeRegistrationBridge,
    nodeHost?: NativeNodeHost,
  ): unknown;
};

export function registerNativeToolPermissionsCallbacks(
  pi: NativeRegistrationHost,
  bridge?: NativeRegistrationBridge,
  _nodeHost?: NativeNodeHost,
): NativeRegistrationResult {
  const packagePath = resolveNativePackagePath();
  if (!packagePath)
    return { mode: "unavailable", reason: "native package disabled" };
  try {
    const loaded = requireNativePackage(
      packagePath,
    ) as Partial<NativeRegistrationModule>;
    if (
      typeof loaded.probe !== "function" ||
      typeof loaded.registerToolPermissionsCallbacks !== "function"
    ) {
      return {
        mode: "unavailable",
        reason: "native registration export unavailable",
      };
    }
    const probe = decodeNativeProbeResponse(
      loaded.probe(createNativeProbeRequest(NATIVE_REGISTRATION_NONCE)),
    );
    if (probe.nonce !== NATIVE_REGISTRATION_NONCE)
      return {
        mode: "unavailable",
        reason: "native registration probe nonce mismatch",
      };
    const response = loaded.registerToolPermissionsCallbacks(
      {
        version: NATIVE_CONTRACT_VERSION,
        operation: "register_callbacks" as NativeOperation,
        nonce: NATIVE_REGISTRATION_NONCE,
      },
      pi,
      bridge,
      _nodeHost,
    ) as Record<string, unknown>;
    if (!response || typeof response !== "object" || Array.isArray(response))
      return {
        mode: "unavailable",
        reason: "native registration response is invalid",
      };
    if (
      response.version !== NATIVE_CONTRACT_VERSION ||
      response.operation !== ("register_callbacks" as NativeOperation) ||
      response.ok !== true ||
      response.nonce !== NATIVE_REGISTRATION_NONCE
    ) {
      return {
        mode: "unavailable",
        reason: "native registration response contract mismatch",
      };
    }
    if (
      !Array.isArray(response.registrations) ||
      !response.registrations.every((item) => typeof item === "string")
    ) {
      return {
        mode: "unavailable",
        reason: "native registration list is invalid",
      };
    }
    return { mode: "native", registrations: response.registrations };
  } catch (error) {
    return {
      mode: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function hasNativeRegistration(
  result: NativeRegistrationResult,
  name: string,
): boolean {
  return result.mode === "native" && result.registrations.includes(name);
}
