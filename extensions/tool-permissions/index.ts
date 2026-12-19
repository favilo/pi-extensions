// story: e03s01
import {
  CONFIG_DIR_NAME,
  generateDiffString,
  getAgentDir,
  isToolCallEventType,
  renderDiff,
  type ExtensionAPI,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  matchesKey,
  Text,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import ignore from "ignore";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { createAuditLogger } from "./audit.ts";
import { nodeHost } from "./node-host.ts";
import { piProjectConfig } from "./pi-project-config.ts";
import { dryRunEdit, preflightEdit, type EditPair } from "./edit-preflight.ts";
import {
  attachChildRuntimeSelection,
  resolveChildRuntimeSelection,
} from "../subagent/account-runtime.ts";
import { parsePermissionRuleJson, type PermissionRule } from "./config.ts";
import {
  createPersistedTrustResolver,
  resolveScopedPermissionDecision,
  type ScopedPermissionDecision,
  type TrustResolver,
} from "./scope.ts";
import { evaluateBashSubcommands } from "./bash-subcommands.ts";
import { isYoloModeEnabled } from "./yolo-mode.ts";
import {
  NATIVE_CONTRACT_VERSION,
  NATIVE_PATH_TRUST_NONCE,
} from "./native-contract.ts";
import { adoptPathTrust } from "./native-path-trust.ts";
import {
  requireNativePackage,
  resolveNativePackagePath,
} from "./native-package.ts";
import {
  NATIVE_AUDIT_WRITE_NONCE,
  recordPermissionAudit,
} from "./native-audit-write.ts";
import {
  hasNativeRegistration,
  registerNativeToolPermissionsCallbacks,
  type NativeRegistrationBridge,
  type NativePermissionReview,
  type NativeReviewActivation,
  type NativeReviewIntent,
} from "./native-registration-loader.ts";
import { fatalNativeEngineUnavailable } from "./native-load-fatal.ts";
import type {
  PermissionDecision,
  ToolPermissionBoundary,
  ToolRequest,
} from "./permission-boundary.ts";
import {
  permissionCallReference,
  putPermissionPreviewInToolCard,
} from "../tool-registry/active-permission-preview.ts";
import { SteeringEditor } from "./steering-editor.ts";
import {
  NATIVE_PROMPT_QUEUE_NONCE,
  PromptQueueDecision,
  confirmWithNative,
  createPromptInteraction,
  isNativePromptQueueLoaded,
  presentBoundPrompt,
  type PresentedPermissionResult,
  type PromptInputAction,
  type PromptInteraction,
  type PromptQueueResult,
  type PromptRuleSaveResult,
  type RuleSaveIntent,
  type SteeringEditorMode,
} from "./native-prompt-queue.ts";
import {
  closePermissionPromptQueue,
  createPermissionPromptIdentity,
  permissionPromptQueueFor,
} from "./prompt-queue.ts";

type ToolCallEventResult = { block: true; reason: string } | undefined;

export type PermissionContext = {
  cwd: string;
  /** The pi tool-call identity for the invocation currently being authorized. */
  toolCallId?: string;
  // Temporary host capability until prompt ownership moves to Rust.
  recordNativeSteering?: (toolCallId: string, steering: string) => boolean;
  discardNativeSteering?: (toolCallId: string) => boolean;
  trackNativePreview?: (
    toolCallId: string,
    review: PromptInteraction,
  ) => number | null;
  hasUI: boolean;
  mode: string;
  ui: {
    confirm(
      title: string,
      body: string,
      options?: { signal?: AbortSignal },
    ): Promise<boolean>;
    custom?<T>(
      factory: (
        tui: {
          requestRender(force?: boolean): void;
          stop(): void;
          start(): void;
        },
        theme: unknown,
        keybindings: unknown,
        done: (value: T) => void,
      ) => unknown,
    ): Promise<T>;
    getEditorText?(): string;
    setEditorText?(text: string): void;
    getToolsExpanded?(): boolean;
    setToolsExpanded?(expanded: boolean): void;
    notify?(message: string, level: "info" | "warning" | "error"): void;
  };
  signal?: AbortSignal;
  sessionId?: string;
  sessionManager?: { getSessionId(): string };
  model?: { provider: string; id: string };
};

type ReadInput = { path?: unknown };
type PathToolInput = { path?: unknown };
type FileEditInput = { path?: unknown; edits?: unknown };

function isEditPair(value: unknown): value is EditPair {
  if (!value || typeof value !== "object") return false;
  const edit = value as Record<string, unknown>;
  return typeof edit.oldText === "string" && typeof edit.newText === "string";
}
type BashInput = { command?: unknown };
type SubagentInput = {
  agent?: unknown;
  task?: unknown;
  tasks?: unknown;
  chain?: unknown;
  agentScope?: unknown;
  cwd?: unknown;
  timeout?: unknown;
  instructions?: unknown;
  abortOnFailure?: unknown;
  account?: unknown;
  model?: unknown;
};

/** Whether a child launch can select credentials or a model outside the default runtime. */
export function requiresSubagentRuntimeApproval(
  input: SubagentInput,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    typeof input.account === "string" ||
    typeof input.model === "string" ||
    Boolean(environment.PI_ACCOUNT_SWITCHER_NEXT_ID) ||
    Boolean(environment.PI_ACCOUNT_SWITCHER_ACTIVE_ID)
  );
}
type EditInput = {
  path?: unknown;
  edits?: Array<{ oldText?: unknown; newText?: unknown }>;
};
type WriteInput = { path?: unknown; content?: unknown };

type AuditEntry = {
  time: string;
  tool: string;
  actor?: ToolRequest["actor"];
  decision: string;
  cwd: string;
  path?: string;
  command?: string;
  subcommand?: string;
  pattern?: string;
  scope?: "project" | "user";
  reason?: string;
  steering?: string;
};

type PermissionPreview = {
  title: string;
  body: string;
  stickyHeader?: string;
  toolCallId: string;
  reviewId: number;
  callReference?: string;
  pinned?: boolean;
};

type PermissionPreviewPublisher = {
  appendEntry?: ExtensionAPI["appendEntry"];
};

type AllowPatternOption = {
  toolName: string;
  suggestedRule: PermissionRule;
  subject: string;
  subcommands?: string[];
  editOnly?: boolean;
};

export type PermissionResult =
  | { allowed: true; decision: "allow_once"; steering?: string }
  | {
      allowed: true;
      decision: "allow_pattern";
      pattern: string;
      scope: "project" | "user";
      steering?: string;
    }
  | { allowed: false; decision: "deny" | "cancel"; steering?: string };

function getUserPermissionsPath(): string {
  return join(getAgentDir(), "permissions.toml");
}
const UNTRUSTED_PROJECT_SAVE =
  "Project permissions cannot be saved because this directory is not trusted.";
const auditLogger = createAuditLogger();
let permissionAuditHomeForTests: string | undefined;
let permissionAuditNowForTests: (() => Date) | undefined;

/** Point host audit writes at a temporary home for tests. */
export function setPermissionAuditHomeForTests(
  homeDir: string | undefined,
  now?: () => Date,
): () => void {
  const previousHome = permissionAuditHomeForTests;
  const previousNow = permissionAuditNowForTests;
  permissionAuditHomeForTests = homeDir;
  permissionAuditNowForTests = now;
  return () => {
    permissionAuditHomeForTests = previousHome;
    permissionAuditNowForTests = previousNow;
  };
}

function auditDestination() {
  if (
    permissionAuditHomeForTests === undefined &&
    permissionAuditNowForTests === undefined
  ) {
    return auditLogger;
  }
  return createAuditLogger({
    homeDir: permissionAuditHomeForTests,
    now: permissionAuditNowForTests,
  });
}

function promptWasCancelled(signal: AbortSignal): boolean {
  return signal.aborted;
}

function ruleFromEditedBuffer(buffer: string): PermissionRule | undefined {
  const line = buffer
    .split("\n")
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate && !candidate.startsWith("#"));
  return line ? parsePermissionRuleJson(line) : undefined;
}

function isInsideDirectory(path: string, directory: string): boolean {
  const rel = relative(resolve(directory), resolve(path));
  return (
    rel === "" ||
    (!rel.startsWith("..") && !rel.startsWith("/") && !rel.match(/^[A-Za-z]:/))
  );
}

function isAiIgnoredPath(path: string, cwd: string): boolean {
  if (!isInsideDirectory(path, cwd)) return false;

  let aiignore = "";
  try {
    aiignore = readFileSync(resolve(cwd, ".aiignore"), "utf8");
  } catch {
    return false;
  }

  const relativePath = relative(resolve(cwd), resolve(path)).replace(
    /\\/g,
    "/",
  );
  return ignore().add(aiignore).ignores(relativePath);
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function exactPattern(value: string): string {
  return `^${escapeRegExpLiteral(value)}$`;
}

/** Prompt prefix surfacing the agent-supplied call reason, when present. */
function reasonPrefix(input: unknown): string {
  const reason = (input as { reason?: unknown } | undefined)?.reason;
  return typeof reason === "string" && reason.trim()
    ? `Reason: ${reason.trim()}\n\n`
    : "";
}

/** Blocked result for a user denial; steering text is embedded so the reason stays bound to the exact invocation's result. */
function deniedResult(
  base: string,
  result: PermissionResult,
): ToolCallEventResult {
  return {
    block: true,
    reason: result.steering ? `${base} (reason: ${result.steering})` : base,
  };
}

function permissionResultAudit(
  result: PermissionResult,
): Pick<AuditEntry, "pattern" | "scope" | "steering"> {
  return {
    pattern: "pattern" in result ? result.pattern : undefined,
    scope: "scope" in result ? result.scope : undefined,
    steering: result.steering,
  };
}

function audit(entry: Omit<AuditEntry, "time">): void {
  if (!resolveNativePackagePath()) {
    auditDestination().write(entry);
    return;
  }
  const now = permissionAuditNowForTests?.() ?? new Date();
  recordPermissionAudit({
    version: NATIVE_CONTRACT_VERSION,
    operation: "audit_write",
    nonce: NATIVE_AUDIT_WRITE_NONCE,
    homeDir: permissionAuditHomeForTests ?? homedir(),
    now: now.toISOString(),
    tool: entry.tool,
    decision: entry.decision,
    cwd: entry.cwd,
    path: entry.path,
    command: entry.command,
    reason: entry.reason,
    actorKind: entry.actor?.kind,
    childId: entry.actor?.kind === "child" ? entry.actor.childId : undefined,
    subcommand: entry.subcommand,
    pattern: entry.pattern,
    scope: entry.scope,
    steering: entry.steering,
  });
}

/** Record one host permission decision through WASM when the package is loaded. */
export function recordToolAudit(entry: Omit<AuditEntry, "time">): void {
  audit(entry);
}

function compact(value: unknown, max = 2000): string {
  const text =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text) return "(no arguments)";
  return text.length > max ? `${text.slice(0, max)}\n…` : text;
}

const SAFE_DEBUG_STRING_FIELDS = new Set([
  "requestId",
  "childId",
  "cwd",
  "inputHash",
  "decision",
  "status",
  "eventType",
  "parentMode",
  "mode",
  "errorType",
  "customType",
]);
const SAFE_DEBUG_BOOLEAN_FIELDS = new Set([
  "parentHasUI",
  "hasUI",
  "hasCustomUI",
]);
const SAFE_DEBUG_NUMBER_FIELDS = new Set(["attempt", "attempts"]);

function debugValueHash(value: unknown): string {
  let serialized: string;
  try {
    serialized =
      JSON.stringify(value, (_key, candidate) =>
        typeof candidate === "bigint" ? candidate.toString() : candidate,
      ) ?? "null";
  } catch {
    serialized = "[unserializable]";
  }
  return createHash("sha256").update(serialized).digest("hex");
}

function safeDebugActor(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const actor = value as { kind?: unknown; childId?: unknown };
  if (actor.kind === "main") return { kind: "main" };
  if (actor.kind === "child" && typeof actor.childId === "string")
    return { kind: "child", childId: actor.childId };
  return undefined;
}

function safeDebugDetails(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return {};
  const source = value as Record<string, unknown>;
  const safe: Record<string, unknown> = {};

  for (const [key, candidate] of Object.entries(source)) {
    if (SAFE_DEBUG_STRING_FIELDS.has(key) && typeof candidate === "string")
      safe[key] = candidate;
    else if (
      SAFE_DEBUG_BOOLEAN_FIELDS.has(key) &&
      typeof candidate === "boolean"
    )
      safe[key] = candidate;
    else if (SAFE_DEBUG_NUMBER_FIELDS.has(key) && typeof candidate === "number")
      safe[key] = candidate;
    else if (key === "actor") safe.actor = safeDebugActor(candidate);
    else if (key === "identity") safe.identity = safeDebugDetails(candidate);
    else if (key === "request" && candidate && typeof candidate === "object") {
      const request = candidate as Record<string, unknown>;
      safe.request = {
        ...safeDebugDetails(request),
        inputHash: debugValueHash(request.input),
      };
    } else if (key === "result") {
      safe.result = safeDebugDetails(candidate);
    } else if (key === "toolName" && typeof candidate === "string") {
      safe.toolNameHash = debugValueHash(candidate);
    } else if (key === "input") {
      safe.inputHash = debugValueHash(candidate);
    } else if (key === "activeTools" && Array.isArray(candidate)) {
      safe.activeTools = candidate.filter(
        (tool): tool is string => typeof tool === "string",
      );
    }
  }

  return safe;
}

let subagentDebugDirectory: string | undefined;

function createPrivateTempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  if (process.platform !== "win32") chmodSync(directory, 0o700);
  return directory;
}

function subagentDebugPath(): string {
  const packagePath = resolveNativePackagePath();
  if (packagePath) {
    const native = requireNativePackage(packagePath) as {
      subagentDebugLogPath?(): string | undefined;
    };
    const announcedPath = native.subagentDebugLogPath?.();
    if (announcedPath && existsSync(dirname(announcedPath)))
      return announcedPath;
  }
  if (!subagentDebugDirectory || !existsSync(subagentDebugDirectory))
    subagentDebugDirectory = createPrivateTempDir("pi-subagent-debug-");
  return join(subagentDebugDirectory, "events.jsonl");
}

export function logSubagentDebug(event: string, details: unknown): void {
  if (process.env.PI_SUBAGENT_DEBUG !== "1") return;
  let descriptor: number | undefined;
  try {
    const noFollow = process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW;
    const nonBlocking =
      process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK;
    descriptor = openSync(
      subagentDebugPath(),
      fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        fsConstants.O_WRONLY |
        noFollow |
        nonBlocking,
      0o600,
    );
    if (!fstatSync(descriptor).isFile()) return;
    if (process.platform !== "win32") fchmodSync(descriptor, 0o600);
    writeSync(
      descriptor,
      `${JSON.stringify({ time: new Date().toISOString(), event, details: safeDebugDetails(details) })}\n`,
      undefined,
      "utf8",
    );
  } catch {
    // Debug logging must never affect permission behavior.
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        /* Ignore debug cleanup errors. */
      }
    }
  }
}

function wrapWithContinuation(
  text: string,
  width: number,
  continuationPrefix: string,
): string[] {
  const availableWidth = Math.max(1, width);
  const prefixWidth = visibleWidth(continuationPrefix);
  if (availableWidth <= prefixWidth)
    return wrapTextWithAnsi(text, availableWidth);

  return wrapTextWithAnsi(text, availableWidth - prefixWidth).map(
    (line, index) => (index === 0 ? line : `${continuationPrefix}${line}`),
  );
}

function isPrintableInput(data: string): boolean {
  return (
    data.length > 0 &&
    !data.startsWith("\x1b") &&
    !data.startsWith("\x00") &&
    !data.startsWith("\x1f") &&
    !/[\x00-\x08\x0b-\x1f\x7f]/.test(data)
  );
}

function readTextIfPresent(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function applyEditPreview(
  oldContent: string,
  edits: Array<{ oldText: string; newText: string }>,
): string {
  const replacements = edits.map((edit, index) => {
    const first = oldContent.indexOf(edit.oldText);
    if (first === -1)
      throw new Error(`edit ${index + 1}: oldText was not found`);

    const second = oldContent.indexOf(
      edit.oldText,
      first + edit.oldText.length,
    );
    if (second !== -1)
      throw new Error(`edit ${index + 1}: oldText matches more than once`);

    return {
      index: first,
      length: edit.oldText.length,
      newText: edit.newText,
      editIndex: index,
    };
  });

  replacements.sort((a, b) => a.index - b.index);
  for (let i = 1; i < replacements.length; i++) {
    const previous = replacements[i - 1];
    const current = replacements[i];
    if (previous.index + previous.length > current.index) {
      throw new Error(
        `edit ${current.editIndex + 1}: replacement overlaps another edit`,
      );
    }
  }

  let next = oldContent;
  for (const replacement of [...replacements].reverse()) {
    next =
      next.slice(0, replacement.index) +
      replacement.newText +
      next.slice(replacement.index + replacement.length);
  }
  return next;
}

function diffPromptBody(
  path: string,
  oldContent: string,
  newContent: string,
  options: { showPath?: boolean; error?: string } = {},
): { body: string; preview: string } {
  const prefix = options.showPath === false ? "" : `Path: ${path}\n\n`;
  if (options.error) {
    const body = `${prefix}Diff preview unavailable: ${options.error}\n\nReview the tool request carefully before allowing it.`;
    return { body, preview: body };
  }

  if (oldContent === newContent) {
    const body = `${prefix}No content changes detected.`;
    return { body, preview: body };
  }

  const { diff } = generateDiffString(oldContent, newContent, 3);
  const preview = renderDiff(diff, { filePath: path });
  const body = prefix + preview;
  return { body, preview };
}

function buildFileEditPrompt(
  toolName: string,
  input: unknown,
  cwd: string,
): { title: string; body: string; preview: string } {
  if (toolName === "write") {
    const { path, content } = input as WriteInput;
    if (typeof path !== "string" || typeof content !== "string") {
      const body = `Invalid write arguments.\n\n${compact(input)}`;
      return {
        title: "Allow write?",
        body,
        preview: body,
      };
    }

    const absolutePath = resolve(cwd, path);
    const oldContent = readTextIfPresent(absolutePath);
    const prompt = diffPromptBody(path, oldContent, content);
    return {
      title: `Allow write to ${path}?`,
      body: prompt.body,
      preview: prompt.preview,
    };
  }

  const { path, edits } = input as EditInput;
  if (typeof path !== "string" || !Array.isArray(edits)) {
    const body = `Invalid edit arguments.\n\n${compact(input)}`;
    return {
      title: "Allow edit?",
      body,
      preview: body,
    };
  }

  const absolutePath = resolve(cwd, path);
  const localPath = relative(cwd, absolutePath);
  const outside =
    localPath === ".." ||
    localPath.startsWith(`..${sep}`) ||
    isAbsolute(localPath);
  const title = `Allow edit to ${outside || !localPath ? absolutePath : localPath}?`;
  const oldContent = normalizeToLF(readTextIfPresent(absolutePath));
  const normalizedEdits = edits.map((edit) => ({
    oldText: normalizeToLF(String(edit.oldText ?? "")),
    newText: normalizeToLF(String(edit.newText ?? "")),
  }));

  try {
    const newContent = applyEditPreview(oldContent, normalizedEdits);
    return {
      title,
      ...diffPromptBody(path, oldContent, newContent, { showPath: false }),
    };
  } catch (error) {
    return {
      title,
      ...diffPromptBody(path, oldContent, oldContent, {
        showPath: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    };
  }
}

function getExternalEditorCommand(): string {
  return (
    process.env.VISUAL ||
    process.env.EDITOR ||
    (process.platform === "win32" ? "notepad" : "nano")
  );
}

export type TuiController = {
  requestRender(force?: boolean): void;
  stop(): void;
  start(): void;
};

async function launchExternalEditor(
  tui: TuiController,
  path: string,
): Promise<boolean> {
  const editorCmd = getExternalEditorCommand();

  try {
    tui.stop();
    process.stdout.write(
      `Launching external editor: ${editorCmd}\nPi will resume when the editor exits.\n`,
    );
    const [editor, ...editorArgs] = editorCmd.split(" ");
    const status = await new Promise<number | null>((resolveStatus) => {
      const child = spawn(editor, [...editorArgs, path], {
        stdio: "inherit",
        shell: process.platform === "win32",
      });
      child.on("error", () => resolveStatus(null));
      child.on("close", (code) => resolveStatus(code));
    });
    return status === 0;
  } finally {
    tui.start();
    tui.requestRender(true);
  }
}

function editorPatternExamples(option: AllowPatternOption): string[] {
  if (option.editOnly) {
    return [
      '# Example: one exact value for an argument named query: {"query":"^example$"}',
    ];
  }
  if (option.toolName === "bash") {
    return ['# Example: one exact command: {"command":"^pwd$"}'];
  }
  return [
    "# Example: a parent folder and all files and folders beneath it:",
    '# {"path":"^/path/to/parent(?:/|$)"}',
    "# Example: one exact file (JSON requires two backslashes for a literal dot):",
    String.raw`# {"path":"^/path/to/parent/notes\\.md$"}`,
  ];
}

async function editPatternInExternalEditor(
  tui: TuiController,
  option: AllowPatternOption,
  scope: "project" | "user",
): Promise<PermissionRule | undefined> {
  const buffer = [
    "# Edit the JSON rule below, save, and exit.",
    "# Fields use dot paths; values are JavaScript RegExp pattern strings.",
    ...(option.editOnly
      ? [
          "# Replace each (?!) placeholder with a regex or delete that field.",
          "# Keep at least one field; an empty allow rule is not saved here.",
        ]
      : ["# An empty object allows every invocation of the tool."]),
    ...editorPatternExamples(option),
    `# Scope: ${scope === "project" ? "repo" : "user"}`,
    `# Tool: ${option.toolName}`,
    `# Subject: ${option.subject.replaceAll("\n", "\n# ")}`,
    "",
    JSON.stringify(option.suggestedRule),
    "",
  ].join("\n");
  const directory = mkdtempSync(join(tmpdir(), "pi-allow-pattern-"));
  const tmpFile = join(directory, "rule.txt");

  try {
    writeFileSync(tmpFile, buffer, "utf8");
    if (!(await launchExternalEditor(tui, tmpFile))) return undefined;
    return ruleFromEditedBuffer(readFileSync(tmpFile, "utf8"));
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

async function presentScrollablePermission(
  pi: PermissionPreviewPublisher,
  ctx: PermissionContext,
  title: string,
  body: string,
  allowPattern: AllowPatternOption | undefined,
  stickyHeader: string | undefined,
  signal: AbortSignal,
  toolCallId: string | undefined,
  previewText?: string,
  activation?: NativeReviewActivation,
  requestReference?: string,
): Promise<PresentedPermissionResult> {
  const callReference = toolCallId
    ? permissionCallReference(toolCallId)
    : (requestReference ??
      (ctx.toolCallId ? permissionCallReference(ctx.toolCallId) : undefined));
  if (ctx.mode !== "tui" || !ctx.ui.custom) {
    const bodyWithHeader = [callReference, stickyHeader, body]
      .filter((line) => line !== undefined)
      .join("\n\n");
    const confirmation =
      confirmWithNative(ctx.ui, title, bodyWithHeader, signal) ??
      ctx.ui.confirm(title, bodyWithHeader, { signal });
    let onAbort: (() => void) | undefined;
    try {
      const cancelled = new Promise<PermissionResult>((resolve) => {
        onAbort = () => resolve({ allowed: false, decision: "cancel" });
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      return await Promise.race([
        confirmation.then((allowed): PermissionResult =>
          allowed === true
            ? { allowed: true, decision: "allow_once" }
            : { allowed: false, decision: "deny" },
        ),
        cancelled,
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  const reportReviewedSave = (
    intent: RuleSaveIntent,
    scope: "project" | "user",
    { outcome, destination }: PromptRuleSaveResult,
  ): boolean => {
    if (outcome === "untrusted") {
      ctx.ui.notify?.(UNTRUSTED_PROJECT_SAVE, "warning");
      return false;
    }
    if (outcome === "failed") {
      ctx.ui.notify?.(
        destination
          ? `Could not save ${scope} permission pattern to ${destination}.`
          : `Could not save ${scope} permission pattern.`,
        "error",
      );
      return false;
    }
    if (outcome !== "allow_current" || signal.aborted) return false;
    if (intent !== "edited") {
      ctx.ui.notify?.(
        `Saved ${scope} permission pattern to ${destination}.`,
        "info",
      );
    }
    return true;
  };
  const acceptsEditedDraft = (rule: PermissionRule): boolean => {
    if (!allowPattern?.editOnly) return true;
    const patterns = Object.values(rule);
    if (patterns.length > 0 && !patterns.includes("(?!)")) return true;
    ctx.ui.notify?.(
      "Provide at least one regex and remove unused placeholders.",
      "warning",
    );
    return false;
  };
  const savePattern = (
    intent: Exclude<RuleSaveIntent, "subcommands">,
    scope: "project" | "user",
    editedRule?: PermissionRule,
  ): boolean => {
    if (!allowPattern || signal.aborted) return false;
    if (
      allowPattern.editOnly &&
      (intent !== "edited" || !editedRule || !acceptsEditedDraft(editedRule))
    )
      return false;
    const saved = interaction.persistRule(
      intent,
      {
        cwd: ctx.cwd,
        scope,
        tool: allowPattern.toolName,
        ruleJson: JSON.stringify(editedRule ?? allowPattern.suggestedRule),
      },
      nodeHost,
      piProjectConfig,
    );
    return reportReviewedSave(intent, scope, saved);
  };

  const subcommandsToSave = activation
    ? []
    : (allowPattern?.subcommands ??
      (allowPattern?.toolName === "bash" && (previewText || body)
        ? evaluateBashSubcommands(previewText || body, ctx.cwd).subcommands.map(
            (s) => s.normalized,
          )
        : []));

  const interaction =
    activation?.interaction ??
    createPromptInteraction(subcommandsToSave.length);
  function trackPreview(): number | null {
    if (!toolCallId || typeof pi.appendEntry !== "function") return null;
    if (ctx.trackNativePreview)
      return ctx.trackNativePreview(toolCallId, interaction);
    const sessionId = ctx.sessionId ?? ctx.sessionManager?.getSessionId();
    return sessionId
      ? interaction.trackPreviewInSession(sessionId, toolCallId)
      : null;
  }

  let restoreToolCard: (() => void) | undefined;
  const showInline = (): (() => void) | undefined => {
    if (!toolCallId) return undefined;
    return putPermissionPreviewInToolCard(toolCallId, {
      kind: "card",
      text: previewText ?? body,
    });
  };
  const showPlaceholder = () =>
    toolCallId
      ? putPermissionPreviewInToolCard(toolCallId, { kind: "pinned" })
      : undefined;
  const legacyPlacement = (): ReturnType<
    NativeReviewActivation["placePreview"]
  > => {
    const prefersPinned =
      allowPattern?.toolName === "bash" && previewText !== undefined;
    if (prefersPinned) {
      const reviewId = trackPreview();
      if (typeof reviewId === "number") {
        restoreToolCard = showPlaceholder();
        return { kind: "pinned", reviewId };
      }
    }
    if (ctx.ui.getToolsExpanded && ctx.ui.setToolsExpanded) {
      restoreToolCard = showInline();
      if (restoreToolCard) return { kind: "inline" };
    }
    if (!prefersPinned) {
      const reviewId = trackPreview();
      if (typeof reviewId === "number") return { kind: "transcript", reviewId };
    }
    return { kind: "prompt" };
  };
  const placement = activation
    ? activation.placePreview({
        ui: ctx.ui,
        canPublish: Boolean(toolCallId && typeof pi.appendEntry === "function"),
        showInline,
        showPlaceholder,
      })
    : legacyPlacement();
  const pinned = placement.kind === "pinned";
  const usesPiExpansion = placement.kind === "inline";
  if (!activation && usesPiExpansion) ctx.ui.setToolsExpanded?.(true);
  const reviewId = "reviewId" in placement ? placement.reviewId : undefined;
  const publishedPreview = typeof reviewId === "number";
  const present = () =>
    interaction.presentCustom(
      ctx.ui,
      (tui, theme: any, keybindings: any, done) => {
        const customFactory = (ctx.ui as any)?.getEditorComponent?.();
        const isVim =
          process.env.PI_VIM_MODE === "1" ||
          Boolean(keybindings?.vimMode) ||
          (ctx as any).settings?.editorMode === "vim" ||
          Boolean(process.env.EDITOR?.includes("vim")) ||
          Boolean(process.env.VISUAL?.includes("vim"));
        const steeringEditor = new SteeringEditor({
          tui: tui as any,
          theme: theme?.editorTheme,
          keybindings,
          customEditorFactory: customFactory,
          vimMode: isVim,
        });
        const finishWithSteering = (
          result: PermissionResult,
          steering: string,
        ): void => {
          // Denials carry the steering text inside the invocation-bound block
          // reason (see deniedResult). Allows annotate the invocation-bound tool
          // result (see the tool_result handler) — no floating steer messages.
          if (result.allowed && toolCallId) {
            if (
              ctx.recordNativeSteering &&
              !ctx.recordNativeSteering(toolCallId, steering)
            ) {
              done({ allowed: false, decision: "cancel" });
              return;
            }
          }
          done({ ...result, steering });
        };

        const editorMode = (): SteeringEditorMode =>
          !isVim
            ? "plain"
            : steeringEditor.getMode() === "insert"
              ? "vim_insert"
              : "vim_normal";

        const render = interaction.createRenderer(
          {
            title,
            callReference,
            stickyHeader,
            publishedPreview: publishedPreview || usesPiExpansion,
            ...(!activation && {
              canSave: Boolean(allowPattern && !allowPattern.editOnly),
              editOnly: allowPattern?.editOnly,
              subcommands: subcommandsToSave,
            }),
          },
          {
            ...(activation
              ? { text: { body, theme, wrap: wrapWithContinuation } }
              : {
                  styled: (style, text, width) =>
                    wrapWithContinuation(
                      style === "heading"
                        ? theme.fg("accent", theme.bold(text))
                        : theme.fg(style, text),
                      width,
                      theme.fg("muted", "… "),
                    ),
                  body: (width) => {
                    const continuationPrefix = theme.fg("muted", "… ");
                    return body
                      .split("\n")
                      .flatMap((line) =>
                        wrapWithContinuation(line, width, continuationPrefix),
                      );
                  },
                }),
            editor: (width) => steeringEditor.render(width),
            editorMode,
            hasMessage: () => Boolean(steeringEditor.getValue().trim()),
          },
        );

        const saveReviewedRule = (
          intent: Exclude<RuleSaveIntent, "subcommands">,
          scope: "user" | "project",
          rule = allowPattern?.suggestedRule,
          steering?: string,
        ): void => {
          if (!rule || !savePattern(intent, scope, rule)) return;
          const result = {
            allowed: true,
            decision: "allow_pattern",
            pattern: JSON.stringify(rule),
            scope,
          } as const;
          if (steering) finishWithSteering(result, steering);
          else done(result);
        };

        const reportSubcommandSave = (
          scope: "user" | "project",
          { outcome, destination, count }: PromptRuleSaveResult,
        ): void => {
          if (outcome === "saved_for_future") {
            ctx.ui.notify?.(
              `Saved ${scope} permission rules for ${count} subcommand(s).`,
              "info",
            );
            tui.requestRender();
          } else if (outcome === "no_selection") {
            ctx.ui.notify?.("No subcommands selected.", "warning");
          } else if (outcome === "untrusted") {
            ctx.ui.notify?.(UNTRUSTED_PROJECT_SAVE, "warning");
          } else if (outcome === "failed") {
            ctx.ui.notify?.(
              destination
                ? `Could not save subcommand rules to ${destination}.`
                : "Could not save subcommand rules.",
              "error",
            );
          }
        };

        const saveSubcommands = (scope: "user" | "project"): void => {
          if (signal.aborted) return;
          reportSubcommandSave(
            scope,
            interaction.persistRule(
              "subcommands",
              {
                cwd: ctx.cwd,
                scope,
                tool: "bash",
                subcommands: subcommandsToSave,
              },
              nodeHost,
              piProjectConfig,
            ),
          );
        };

        const reportEditError = (error: unknown): void => {
          if (interaction.isOpen() && !signal.aborted) {
            ctx.ui.notify?.(
              error instanceof Error ? error.message : String(error),
              "error",
            );
          }
        };
        const readEditedRule = async (scope: "project" | "user") => {
          if (!allowPattern) return undefined;
          try {
            return await editPatternInExternalEditor(tui, allowPattern, scope);
          } catch (error: unknown) {
            reportEditError(error);
            return undefined;
          }
        };
        const editRule = (scope: "project" | "user"): void => {
          void readEditedRule(scope)
            .then((rule) => {
              if (rule && interaction.isOpen() && !signal.aborted) {
                saveReviewedRule("edited", scope, rule);
              }
            })
            .catch(reportEditError)
            .finally(() => interaction.endRuleEdit());
        };

        const redraw = (): void => tui.requestRender();
        const forwardToEditor = (data: string, focused: boolean): void => {
          steeringEditor.focused = focused;
          steeringEditor.handleInput(data);
          redraw();
        };
        const dispatch = (
          action: PromptInputAction,
          data: string,
          focused: boolean,
        ): void => {
          switch (action) {
            case "redraw":
              redraw();
              return;
            case "forward_to_editor":
              forwardToEditor(data, focused);
              return;
            case "allow":
              done({ allowed: true, decision: "allow_once" });
              return;
            case "deny":
              done({ allowed: false, decision: "deny" });
              return;
            case "save_user":
              saveReviewedRule("review", "user");
              return;
            case "save_project":
              saveReviewedRule("review", "project");
              return;
            case "save_subcommands_user":
              saveSubcommands("user");
              return;
            case "save_subcommands_project":
              saveSubcommands("project");
              return;
            case "edit_user_rule":
            case "edit_project_rule":
              editRule(action === "edit_user_rule" ? "user" : "project");
              return;
            case "steer_allow":
            case "steer_deny":
            case "steer_save_user":
            case "steer_save_project": {
              steeringEditor.focused = focused;
              const intent =
                action === "steer_allow"
                  ? "allow"
                  : action === "steer_deny"
                    ? "deny"
                    : action === "steer_save_user"
                      ? "save_user"
                      : "save_project";
              const submission = interaction.steeringSubmission(
                intent,
                steeringEditor.getValue().trim(),
              );
              if (!submission || signal.aborted) return;
              const { message } = submission;
              if (submission.action === "deny") {
                done({ allowed: false, decision: "deny", steering: message });
              } else if (message && submission.action === "allow") {
                finishWithSteering(
                  { allowed: true, decision: "allow_once" },
                  message,
                );
              } else if (message) {
                saveReviewedRule(
                  "steering",
                  submission.action === "save_user" ? "user" : "project",
                  undefined,
                  message,
                );
              }
            }
          }
        };

        const handleInput = interaction.createInputHandler({
          decode(data) {
            const expandKey =
              typeof keybindings?.matches === "function"
                ? Boolean(keybindings.matches(data, "app.tools.expand"))
                : matchesKey(data, "ctrl+o");
            if (
              !activation &&
              expandKey &&
              usesPiExpansion &&
              ctx.ui.getToolsExpanded
            ) {
              ctx.ui.setToolsExpanded?.(!ctx.ui.getToolsExpanded());
            }
            const shiftedSave = matchesKey(data, "ctrl+shift+a");
            const shiftedEdit = matchesKey(data, "ctrl+shift+e");
            const canDecodeSave =
              activation || (allowPattern && !allowPattern.editOnly);
            const canDecodeEdit = activation || allowPattern;
            return {
              expand:
                expandKey &&
                (publishedPreview || Boolean(activation && usesPiExpansion)),
              tab: matchesKey(data, "tab"),
              escape: matchesKey(data, "escape"),
              approve: matchesKey(data, "ctrl+y"),
              deny: matchesKey(data, "ctrl+d"),
              saveUser: Boolean(canDecodeSave && shiftedSave),
              saveProject: Boolean(
                canDecodeSave && !shiftedSave && matchesKey(data, "ctrl+a"),
              ),
              editUserRule: Boolean(canDecodeEdit && shiftedEdit),
              editProjectRule: Boolean(
                canDecodeEdit && !shiftedEdit && matchesKey(data, "ctrl+e"),
              ),
              subcommands: data === "s" || matchesKey(data, "ctrl+s"),
            };
          },
          editorMode,
          cancelled: () => signal.aborted,
          ...(activation
            ? {
                activated: {
                  inlineExpansion: usesPiExpansion ? ctx.ui : undefined,
                  redraw,
                  forwardToEditor,
                  steeringText(focused) {
                    steeringEditor.focused = focused;
                    return steeringEditor.getValue();
                  },
                  finish: done,
                  persistence: {
                    nodeHost,
                    projectConfig: piProjectConfig,
                    report(intent, scope, result) {
                      if (intent === "subcommands")
                        reportSubcommandSave(scope, result);
                      else reportReviewedSave(intent, scope, result);
                    },
                  },
                  editor: {
                    launch: (path) => launchExternalEditor(tui, path),
                    report: (message, level) => ctx.ui.notify?.(message, level),
                  },
                },
              }
            : { dispatch }),
        });
        return { render, handleInput };
      },
      () => signal.aborted,
      (cancel) => {
        signal.addEventListener("abort", cancel, { once: true });
        return () => signal.removeEventListener("abort", cancel);
      },
    );

  try {
    if (typeof reviewId === "number" && toolCallId) {
      pi.appendEntry?.<PermissionPreview>("permission-preview", {
        title,
        body: previewText ?? body,
        ...(stickyHeader ? { stickyHeader } : {}),
        callReference,
        toolCallId,
        reviewId,
        pinned,
      });
    }
    return await present();
  } finally {
    restoreToolCard?.();
  }
}

function permissionParentSessionId(ctx: PermissionContext): string {
  const sessionId = ctx.sessionId ?? ctx.sessionManager?.getSessionId();
  if (!sessionId)
    throw new Error("Permission prompt session identity is unavailable.");
  return sessionId;
}

type ScrollablePermissionRequest = Pick<
  ToolRequest,
  "actor" | "toolName" | "cwd" | "input" | "toolCallId"
>;

function promptResolution(result: PermissionResult): {
  decision: PromptQueueDecision;
  steering?: string;
} {
  if (result.decision === "cancel")
    return { decision: PromptQueueDecision.Deny };
  return {
    decision: result.allowed
      ? PromptQueueDecision.Allow
      : PromptQueueDecision.Deny,
    ...(result.steering !== undefined ? { steering: result.steering } : {}),
  };
}

function boundDecisionAgrees(
  bound: PromptQueueResult,
  outcome: PermissionResult,
): boolean {
  if (outcome.decision === "cancel") {
    return (
      bound.decision === PromptQueueDecision.Deny &&
      bound.steering === undefined
    );
  }
  const expected = outcome.allowed
    ? PromptQueueDecision.Allow
    : PromptQueueDecision.Deny;
  return bound.decision === expected && bound.steering === outcome.steering;
}

function acceptBoundPermission(
  bound: PromptQueueResult,
  outcome: PermissionResult | undefined,
  queueId: string,
): PermissionResult {
  if (
    outcome &&
    bound.ok &&
    bound.toolCallId === queueId &&
    boundDecisionAgrees(bound, outcome)
  ) {
    return outcome;
  }
  return { allowed: false, decision: "deny" };
}

async function presentOnNativePromptQueue(
  ctx: PermissionContext,
  request: ScrollablePermissionRequest,
  queueId: string,
  present: (signal: AbortSignal) => Promise<PermissionResult>,
): Promise<PermissionResult> {
  if (ctx.signal?.aborted) return { allowed: false, decision: "cancel" };
  const sessionId = permissionParentSessionId(ctx);
  const abort = new AbortController();
  const abortFromParent = (): void => abort.abort();
  ctx.signal?.addEventListener("abort", abortFromParent);
  let outcome: PermissionResult | undefined;
  try {
    const prompt = presentBoundPrompt(
      {
        version: NATIVE_CONTRACT_VERSION,
        operation: "prompt_queue",
        nonce: NATIVE_PROMPT_QUEUE_NONCE,
        toolCallId: queueId,
        sessionId,
      },
      async (prompt) => {
        if (prompt.toolCallId !== queueId || promptWasCancelled(abort.signal)) {
          outcome = {
            allowed: false,
            decision: promptWasCancelled(abort.signal) ? "cancel" : "deny",
          };
          return { decision: PromptQueueDecision.Deny };
        }
        outcome = await present(abort.signal);
        return promptResolution(outcome);
      },
    );
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined);
      abort.signal.addEventListener("abort", onAbort, { once: true });
      if (promptWasCancelled(abort.signal)) onAbort();
    });
    let bound: Awaited<typeof prompt> | undefined;
    try {
      bound = await Promise.race([prompt, cancelled]);
    } finally {
      if (onAbort) abort.signal.removeEventListener("abort", onAbort);
    }
    if (bound && !bound.ok) abort.abort();
    const accepted =
      !bound || promptWasCancelled(abort.signal)
        ? { allowed: false as const, decision: "cancel" as const }
        : acceptBoundPermission(bound, outcome, queueId);
    if (outcome?.allowed && !accepted.allowed && request.toolCallId) {
      ctx.discardNativeSteering?.(request.toolCallId);
    }
    return accepted;
  } finally {
    ctx.signal?.removeEventListener("abort", abortFromParent);
  }
}

async function askScrollablePermission(
  pi: PermissionPreviewPublisher,
  ctx: PermissionContext,
  request: ScrollablePermissionRequest,
  title: string,
  body: string,
  allowPattern?: AllowPatternOption,
  stickyHeader?: string,
  previewText?: string,
): Promise<PermissionResult> {
  const identity = createPermissionPromptIdentity(request);
  logSubagentDebug("permission-queue-enqueue", { identity });
  const present = async (signal: AbortSignal): Promise<PermissionResult> => {
    logSubagentDebug("permission-queue-present", { identity });
    try {
      const result = await presentScrollablePermission(
        pi,
        ctx,
        title,
        body,
        allowPattern,
        stickyHeader,
        signal,
        request.toolCallId,
        previewText,
        undefined,
        request.actor.kind === "main" && ctx.toolCallId
          ? permissionCallReference(ctx.toolCallId)
          : `Permission request: ${identity.requestId}`,
      );
      logSubagentDebug("permission-queue-settle", {
        identity,
        decision: result.decision,
      });
      return "allowed" in result
        ? result
        : { allowed: false, decision: "deny" };
    } catch (error) {
      logSubagentDebug("permission-queue-error", {
        identity,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      throw error;
    }
  };

  if (!isNativePromptQueueLoaded()) {
    return permissionPromptQueueFor(permissionParentSessionId(ctx)).enqueue({
      identity,
      cancel: { allowed: false, decision: "cancel" },
      signal: ctx.signal,
      present,
    });
  }

  const queueId =
    request.toolCallId && request.toolCallId.length > 0
      ? request.toolCallId
      : identity.requestId;
  return presentOnNativePromptQueue(ctx, request, queueId, present);
}

export async function promptToolPermissionRequest(
  pi: Pick<ExtensionAPI, "sendUserMessage"> & PermissionPreviewPublisher,
  ctx: PermissionContext,
  request: ToolRequest,
): Promise<"allow" | "deny" | "cancel"> {
  logSubagentDebug("permission-prompt-enter", {
    request,
    mode: ctx.mode,
    hasUI: ctx.hasUI,
    hasCustomUI: typeof ctx.ui.custom === "function",
  });
  const actor =
    request.actor.kind === "child"
      ? `subagent \"${request.actor.childId}\"`
      : "the main agent";
  const result = await askScrollablePermission(
    pi,
    ctx,
    request,
    `Allow ${actor} to use ${request.toolName}?`,
    [
      `${actor} requested a tool through the shared permission boundary.`,
      "",
      `Tool: ${request.toolName}`,
      `Working directory: ${request.cwd}`,
      ...(request.steering ? [`Steering: ${request.steering}`] : []),
      "",
      "Arguments:",
      compact(request.input, 8000),
    ].join("\n"),
  );
  const decision = result.allowed ? "allow" : result.decision;
  logSubagentDebug("permission-prompt-result", { request, decision, result });
  return decision;
}

async function handleConfigurationDiagnostic(
  result: ScopedPermissionDecision,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult | "allow_once" | undefined> {
  if (!result.diagnostic) return undefined;
  const reason = `${result.diagnostic}${result.path ? `\n\nPath: ${result.path}` : ""}`;
  if (!ctx.hasUI) {
    const blocked = `Blocked tool call: ${reason}`;
    audit({
      tool: "permissions",
      decision: "deny_policy_error",
      cwd: ctx.cwd,
      reason: blocked,
    });
    return { block: true, reason: blocked };
  }
  const warning = await askScrollablePermission(
    pi,
    ctx,
    {
      actor: { kind: "main" },
      toolName: "permissions",
      input: { diagnostic: result.diagnostic, path: result.path },
      cwd: ctx.cwd,
    },
    "Permission policy warning",
    reason,
  );
  if (warning.allowed) {
    audit({
      tool: "permissions",
      decision: "allow_once_policy_warning",
      cwd: ctx.cwd,
      path: result.path,
    });
    return "allow_once";
  }
  const blocked =
    "Tool call blocked because the permission policy could not be read.";
  audit({
    tool: "permissions",
    decision: "deny_policy_error",
    cwd: ctx.cwd,
    path: result.path,
    reason: blocked,
  });
  return { block: true, reason: blocked };
}

export function resolveToolPermissionDecision(
  toolName: string,
  input: unknown,
  cwd: string,
  options: {
    userPermissionsPath?: string;
    trustResolver?: Parameters<
      typeof resolveScopedPermissionDecision
    >[0]["trustResolver"];
  } = {},
): ScopedPermissionDecision {
  return resolveScopedPermissionDecision({
    cwd,
    toolName,
    input,
    userPermissionsPath:
      options.userPermissionsPath ?? getUserPermissionsPath(),
    configDirName: CONFIG_DIR_NAME,
    trustResolver:
      options.trustResolver ?? createPersistedTrustResolver(getAgentDir()),
  });
}

type PermissionResolverOptions = Parameters<
  typeof resolveToolPermissionDecision
>[3];

const IMPLICIT_PROJECT_PATH_TOOLS = new Set(["read", "grep", "find", "ls"]);
const CONFIGURED_PATH_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "write",
  "edit",
]);
const NONEXISTENT_PATH_TOOLS = new Set(["write", "edit", "subagent_result"]);

type CanonicalPermissionPath = {
  path: string;
  cwd: string;
  nativeDecision?: PermissionDecision;
  nativeAiignoreMatch?: boolean;
  nativeDiagnostic?: string;
};

function pathTrustRequest(
  toolName: string,
  requestedPath: string,
  cwd: string,
  trustResolver: TrustResolver,
) {
  let trustPath: string | null = null;
  let trustDecision = false;
  try {
    const trust = trustResolver(cwd);
    if (trust?.decision) {
      trustPath = trust.path;
      trustDecision = true;
    }
  } catch {
    trustPath = null;
    trustDecision = false;
  }
  return {
    version: NATIVE_CONTRACT_VERSION,
    operation: "path_trust" as const,
    nonce: NATIVE_PATH_TRUST_NONCE,
    tool: toolName,
    requestedPath,
    cwd,
    trustPath,
    trustDecision,
  };
}

function canonicalPermissionPath(
  toolName: string,
  requestedPath: string,
  cwd: string,
): CanonicalPermissionPath {
  const adopted = adoptPathTrust(
    pathTrustRequest(
      toolName,
      requestedPath,
      cwd,
      createPersistedTrustResolver(getAgentDir()),
    ),
  );
  if (adopted.status === "invalid") {
    throw new Error(adopted.diagnostic);
  }
  if (adopted.status === "ready") {
    return {
      path: adopted.result.path,
      cwd: adopted.result.cwd,
      nativeDecision: adopted.result.decision,
      nativeAiignoreMatch: adopted.result.aiignoreMatch,
      nativeDiagnostic: adopted.result.diagnostic,
    };
  }
  try {
    const canonicalCwd = realpathSync(cwd);
    const absolutePath = resolve(canonicalCwd, requestedPath || ".");
    try {
      return { path: realpathSync(absolutePath), cwd: canonicalCwd };
    } catch (error) {
      if (
        !NONEXISTENT_PATH_TOOLS.has(toolName) ||
        (error as NodeJS.ErrnoException).code !== "ENOENT"
      )
        throw error;
      const canonicalParent = realpathSync(dirname(absolutePath));
      return {
        path: join(canonicalParent, basename(absolutePath)),
        cwd: canonicalCwd,
      };
    }
  } catch (error) {
    throw new Error(
      `Could not canonicalize ${toolName} path: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function normalizedPermissionInput(request: ToolRequest): {
  input: unknown;
  canonicalCwd?: string;
} {
  if (
    !CONFIGURED_PATH_TOOLS.has(request.toolName) ||
    typeof request.input !== "object" ||
    request.input === null
  ) {
    return { input: request.input };
  }
  const input = request.input as Record<string, unknown>;
  const requestedPath = typeof input.path === "string" ? input.path : "";
  const canonical = canonicalPermissionPath(
    request.toolName,
    requestedPath,
    request.cwd,
  );
  const normalizedInput = { ...input, path: canonical.path };
  request.input = normalizedInput;
  return { input: normalizedInput, canonicalCwd: canonical.cwd };
}

/** Shared policy contract for equivalent main-agent and child tool requests. */
export function resolvePermissionDecisionForRequest(
  request: ToolRequest,
  options: PermissionResolverOptions = {},
): PermissionDecision {
  if (
    CONFIGURED_PATH_TOOLS.has(request.toolName) &&
    typeof request.input === "object" &&
    request.input !== null
  ) {
    const input = request.input as Record<string, unknown>;
    const requestedPath = typeof input.path === "string" ? input.path : "";
    const trustResolver =
      options.trustResolver ?? createPersistedTrustResolver(getAgentDir());
    const adopted = adoptPathTrust(
      pathTrustRequest(
        request.toolName,
        requestedPath,
        request.cwd,
        trustResolver,
      ),
    );
    if (adopted.status === "invalid") return "deny";
    if (adopted.status === "ready") {
      const normalizedInput = { ...input, path: adopted.result.path };
      request.input = normalizedInput;
      const implicit = IMPLICIT_PROJECT_PATH_TOOLS.has(request.toolName);
      if (adopted.result.decision === "deny") return "deny";
      if (adopted.result.diagnostic) return "ask";
      if (
        adopted.result.decision === "allow" &&
        adopted.result.projectMatched === true
      )
        return "allow";
      const resolved = resolveToolPermissionDecision(
        request.toolName,
        normalizedInput,
        request.cwd,
        {
          ...options,
          trustResolver: adopted.result.trustEligible
            ? () => null
            : trustResolver,
        },
      );
      if (resolved.diagnostic) throw new Error(resolved.diagnostic);
      if (resolved.decision === "deny") return "deny";
      if (adopted.result.decision === "allow" || resolved.decision === "allow")
        return "allow";
      if (!implicit) return resolved.decision;
      return isInsideDirectory(adopted.result.path, adopted.result.cwd)
        ? "allow"
        : "ask";
    }
  }
  const { input, canonicalCwd } = normalizedPermissionInput(request);
  if (
    request.toolName === "bash" &&
    typeof input === "object" &&
    input !== null &&
    typeof (input as any).command === "string"
  ) {
    const subcommandEval = evaluateBashSubcommands(
      (input as any).command,
      request.cwd,
      options,
    );
    return subcommandEval.decision;
  }
  const resolved = resolveToolPermissionDecision(
    request.toolName,
    input,
    request.cwd,
    options,
  );
  if (resolved.diagnostic) throw new Error(resolved.diagnostic);
  if (resolved.decision === "deny") return "deny";
  if (!IMPLICIT_PROJECT_PATH_TOOLS.has(request.toolName))
    return resolved.decision;

  const path = (input as { path: string }).path;
  const projectCwd = canonicalCwd ?? request.cwd;
  if (isAiIgnoredPath(path, projectCwd)) return "deny";
  if (resolved.decision === "allow") return "allow";
  return isInsideDirectory(path, projectCwd) ? "allow" : "ask";
}

export function createToolPermissionBoundary(options: {
  prompt?: ToolPermissionBoundary["prompt"];
  execute: ToolPermissionBoundary["execute"];
  validate?: ToolPermissionBoundary["validate"];
  audit?: ToolPermissionBoundary["audit"];
}): ToolPermissionBoundary {
  return {
    evaluate: async (request) => resolvePermissionDecisionForRequest(request),
    prompt: options.prompt,
    execute: options.execute,
    validate: options.validate,
    audit:
      options.audit ??
      ((entry) =>
        audit({
          tool: entry.toolName,
          actor: entry.actor,
          decision: entry.decision,
          cwd: entry.cwd,
          reason: entry.reason,
        })),
  };
}

function configuredDecision(
  toolName: string,
  input: unknown,
  cwd: string,
): ScopedPermissionDecision {
  return resolveToolPermissionDecision(toolName, input, cwd);
}

function configuredDeny(
  toolName: string,
  ctx: PermissionContext,
  details: Pick<AuditEntry, "path" | "command"> = {},
): ToolCallEventResult {
  const reason = `Blocked ${toolName}: arguments match a configured deny rule.`;
  audit({
    tool: toolName,
    decision: "deny_pattern",
    cwd: ctx.cwd,
    ...details,
    reason,
  });
  return { block: true, reason };
}

function blockedByAiignore(
  toolName: string,
  requestedPath: string,
  absolutePath: string,
  ignoreCwd: string,
  ctx: PermissionContext,
): ToolCallEventResult {
  const reason = `Blocked ${toolName}: ${requestedPath || "."} is matched by ${resolve(ignoreCwd, ".aiignore")}.`;
  audit({
    tool: toolName,
    decision: "deny_aiignore",
    cwd: ctx.cwd,
    path: absolutePath,
    reason,
  });
  return { block: true, reason };
}

async function handleNativePathDiagnostic(
  toolName: string,
  canonical: CanonicalPermissionPath,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult | "allow" | undefined> {
  const diagnostic = canonical.nativeDiagnostic;
  if (!diagnostic) return undefined;
  const absolutePath = canonical.path;
  if (!ctx.hasUI) {
    const reason = `Blocked ${toolName}: ${diagnostic}`;
    audit({
      tool: toolName,
      decision: "deny_policy_error",
      cwd: ctx.cwd,
      path: absolutePath,
      reason,
    });
    return { block: true, reason };
  }
  const result = await askScrollablePermission(
    pi,
    ctx,
    {
      actor: { kind: "main" },
      toolName,
      input: { path: absolutePath, diagnostic },
      cwd: ctx.cwd,
      toolCallId: ctx.toolCallId,
    },
    "Permission file needs attention",
    `${diagnostic}\n\nPath: ${absolutePath}\n\nAllow this call once so the file can be fixed. This does not save a rule.`,
  );
  audit({
    tool: toolName,
    decision: result.decision,
    cwd: ctx.cwd,
    path: absolutePath,
    ...permissionResultAudit(result),
  });
  if (!result.allowed) return deniedResult(`User denied ${toolName}.`, result);
  return "allow";
}

async function handlePathPermission(
  toolName: string,
  input: PathToolInput,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult> {
  const requestedPath = typeof input.path === "string" ? input.path : "";
  let canonical: CanonicalPermissionPath;
  try {
    canonical = canonicalPermissionPath(toolName, requestedPath, ctx.cwd);
    input.path = canonical.path;
  } catch (error) {
    const reason = `Blocked ${toolName}: ${error instanceof Error ? error.message : String(error)}`;
    audit({
      tool: toolName,
      decision: "deny_path_resolution",
      cwd: ctx.cwd,
      reason,
    });
    return { block: true, reason };
  }
  const absolutePath = canonical.path;
  const normalizedInput = { ...input, path: absolutePath };
  const decision = configuredDecision(toolName, normalizedInput, ctx.cwd);
  const configurationResult = await handleConfigurationDiagnostic(
    decision,
    ctx,
    pi,
  );
  if (configurationResult === "allow_once") return;
  if (configurationResult) return configurationResult;

  if (decision.decision === "deny")
    return configuredDeny(toolName, ctx, { path: absolutePath });
  if (canonical.nativeDecision === "deny") {
    if (canonical.nativeAiignoreMatch)
      return blockedByAiignore(
        toolName,
        requestedPath,
        absolutePath,
        canonical.cwd,
        ctx,
      );
    return configuredDeny(toolName, ctx, { path: absolutePath });
  }
  const nativeDiagnostic = await handleNativePathDiagnostic(
    toolName,
    canonical,
    ctx,
    pi,
  );
  if (nativeDiagnostic === "allow") return;
  if (nativeDiagnostic) return nativeDiagnostic;
  if (
    canonical.nativeDecision === undefined &&
    isAiIgnoredPath(absolutePath, canonical.cwd)
  )
    return blockedByAiignore(
      toolName,
      requestedPath,
      absolutePath,
      canonical.cwd,
      ctx,
    );
  if (
    canonical.nativeDecision === "allow" ||
    decision.decision === "allow" ||
    isInsideDirectory(absolutePath, canonical.cwd)
  ) {
    if (decision.decision === "allow")
      audit({
        tool: toolName,
        decision: "allow_pattern",
        cwd: ctx.cwd,
        path: absolutePath,
        reason: decision.source,
      });
    return;
  }
  if (!ctx.hasUI) {
    const reason = `Blocked ${toolName}: accessing paths outside the project requires explicit interactive permission or an allow rule.`;
    audit({
      tool: toolName,
      decision: "deny_no_ui",
      cwd: ctx.cwd,
      path: absolutePath,
      reason,
    });
    return { block: true, reason };
  }

  const result = await askScrollablePermission(
    pi,
    ctx,
    {
      actor: { kind: "main" },
      toolName,
      input: normalizedInput,
      cwd: ctx.cwd,
      toolCallId: ctx.toolCallId,
    },
    `Allow external ${toolName} path?`,
    `pi wants to use ${toolName} on a path outside the project directory.\n\nProject: ${canonical.cwd}\nPath: ${absolutePath}\n\nRules are stored under permissions.read in ${getUserPermissionsPath()}.`,
    {
      toolName,
      suggestedRule: { path: exactPattern(absolutePath) },
      subject: absolutePath,
    },
  );

  audit({
    tool: toolName,
    decision: result.decision,
    cwd: ctx.cwd,
    path: absolutePath,
    ...permissionResultAudit(result),
  });
  if (!result.allowed)
    return deniedResult(`User denied external ${toolName} path.`, result);
}

async function handleReadPermission(
  input: ReadInput,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult> {
  return handlePathPermission("read", input, ctx, pi);
}

type SubagentResultExportInput = {
  id?: unknown;
  full_context?: unknown;
  overwrite?: unknown;
};

async function handleSubagentResultExportPermission(
  input: SubagentResultExportInput,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult> {
  let requestedPath =
    typeof input.full_context === "string" ? input.full_context : "";
  if (requestedPath.startsWith("@")) requestedPath = requestedPath.slice(1);
  let absolutePath: string;
  try {
    absolutePath = canonicalPermissionPath(
      "write",
      requestedPath,
      ctx.cwd,
    ).path;
    input.full_context = absolutePath;
  } catch (error) {
    const reason = `Blocked write: ${error instanceof Error ? error.message : String(error)}`;
    audit({
      tool: "write",
      decision: "deny_path_resolution",
      cwd: ctx.cwd,
      reason,
    });
    return { block: true, reason };
  }

  const decision = configuredDecision("write", { path: absolutePath }, ctx.cwd);
  const configurationResult = await handleConfigurationDiagnostic(
    decision,
    ctx,
    pi,
  );
  if (configurationResult === "allow_once") return;
  if (configurationResult) return configurationResult;

  if (decision.decision === "deny")
    return configuredDeny("write", ctx, { path: absolutePath });
  if (decision.decision === "allow") {
    audit({
      tool: "write",
      decision: "allow_pattern",
      cwd: ctx.cwd,
      path: absolutePath,
    });
    return;
  }
  if (!ctx.hasUI) {
    const reason =
      "Blocked write: file edits require explicit interactive permission or an allow rule.";
    audit({
      tool: "write",
      decision: "deny_no_ui",
      cwd: ctx.cwd,
      path: absolutePath,
      reason,
    });
    return { block: true, reason };
  }

  const childId = typeof input.id === "string" ? input.id : "unknown";
  const overwriteStr = input.overwrite ? "true" : "false";

  const result = await askScrollablePermission(
    pi,
    ctx,
    {
      actor: { kind: "main" },
      toolName: "write",
      input: { path: absolutePath },
      cwd: ctx.cwd,
      toolCallId: ctx.toolCallId,
    },
    "Export subagent result?",
    [
      "Export full versioned child context to a local file.",
      "",
      `Child ID: ${childId}`,
      `Target: ${absolutePath}`,
      `Overwrite: ${overwriteStr}`,
    ].join("\n"),
    {
      toolName: "write",
      suggestedRule: { path: exactPattern(absolutePath) },
      subject: absolutePath,
    },
    `Path: ${requestedPath || absolutePath}`,
  );

  audit({
    tool: "write",
    decision: result.decision,
    cwd: ctx.cwd,
    path: absolutePath,
    ...permissionResultAudit(result),
  });
  if (!result.allowed) return deniedResult("User denied write.", result);
}

async function handleFileEditPermission(
  toolName: string,
  input: FileEditInput,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult> {
  const requestedPath = typeof input.path === "string" ? input.path : "";
  let canonical: CanonicalPermissionPath;
  try {
    canonical = canonicalPermissionPath(toolName, requestedPath, ctx.cwd);
    input.path = canonical.path;
  } catch (error) {
    const reason = `Blocked ${toolName}: ${error instanceof Error ? error.message : String(error)}`;
    audit({
      tool: toolName,
      decision: "deny_path_resolution",
      cwd: ctx.cwd,
      reason,
    });
    return { block: true, reason };
  }
  const absolutePath = canonical.path;
  if (
    toolName === "edit" &&
    Array.isArray(input.edits) &&
    input.edits.every(isEditPair)
  ) {
    const preflight = await preflightEdit(absolutePath, input.edits);
    if (!preflight.ok) {
      audit({
        tool: toolName,
        decision: "deny_preflight",
        cwd: ctx.cwd,
        path: absolutePath,
        reason: preflight.reason,
      });
      return { block: true, reason: preflight.reason };
    }
  }
  const decision = configuredDecision(
    toolName,
    { ...input, path: absolutePath },
    ctx.cwd,
  );
  const configurationResult = await handleConfigurationDiagnostic(
    decision,
    ctx,
    pi,
  );
  if (configurationResult === "allow_once") return;
  if (configurationResult) return configurationResult;

  if (decision.decision === "deny")
    return configuredDeny(toolName, ctx, { path: absolutePath });
  if (canonical.nativeDecision === "deny") {
    if (canonical.nativeAiignoreMatch)
      return blockedByAiignore(
        toolName,
        requestedPath,
        absolutePath,
        canonical.cwd,
        ctx,
      );
    return configuredDeny(toolName, ctx, { path: absolutePath });
  }
  const nativeDiagnostic = await handleNativePathDiagnostic(
    toolName,
    canonical,
    ctx,
    pi,
  );
  if (nativeDiagnostic === "allow") return;
  if (nativeDiagnostic) return nativeDiagnostic;
  if (decision.decision === "allow" || canonical.nativeDecision === "allow") {
    audit({
      tool: toolName,
      decision: "allow_pattern",
      cwd: ctx.cwd,
      path: absolutePath,
    });
    return;
  }
  if (!ctx.hasUI) {
    const reason = `Blocked ${toolName}: file edits require explicit interactive permission or an allow rule.`;
    audit({
      tool: toolName,
      decision: "deny_no_ui",
      cwd: ctx.cwd,
      path: absolutePath,
      reason,
    });
    return { block: true, reason };
  }

  const prompt = buildFileEditPrompt(toolName, input, canonical.cwd);
  const result = await askScrollablePermission(
    pi,
    ctx,
    {
      actor: { kind: "main" },
      toolName,
      input: { ...input, path: absolutePath },
      cwd: ctx.cwd,
      toolCallId: ctx.toolCallId,
    },
    prompt.title,
    reasonPrefix(input) + prompt.body,
    {
      toolName,
      suggestedRule: { path: exactPattern(absolutePath) },
      subject: absolutePath,
    },
    toolName === "edit" ? undefined : `Path: ${requestedPath || absolutePath}`,
    prompt.preview,
  );

  audit({
    tool: toolName,
    decision: result.decision,
    cwd: ctx.cwd,
    path: absolutePath,
    ...permissionResultAudit(result),
  });
  if (!result.allowed) return deniedResult(`User denied ${toolName}.`, result);
}

async function handleBashPermission(
  input: BashInput,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult> {
  const command = typeof input.command === "string" ? input.command : "";
  const subcommandEval = evaluateBashSubcommands(command, ctx.cwd, {
    audit: (entry) => {
      if (typeof entry.decision === "string") {
        audit({
          tool: "bash",
          cwd: ctx.cwd,
          ...entry,
          decision: entry.decision,
        });
      }
    },
  });
  const decision = configuredDecision("bash", input, ctx.cwd);
  const configurationResult = await handleConfigurationDiagnostic(
    decision,
    ctx,
    pi,
  );
  if (configurationResult === "allow_once") return;
  if (configurationResult) return configurationResult;

  if (subcommandEval.decision === "deny") {
    const reason =
      subcommandEval.reason ||
      "Blocked bash: arguments match a configured deny rule.";
    audit({
      tool: "bash",
      decision: "deny_pattern",
      cwd: ctx.cwd,
      command,
      reason,
    });
    return { block: true, reason };
  }
  if (subcommandEval.decision === "allow") {
    audit({
      tool: "bash",
      decision: "allow_pattern",
      cwd: ctx.cwd,
      command,
      reason: subcommandEval.source,
    });
    return;
  }
  if (!ctx.hasUI) {
    const reason =
      "Blocked bash command: command requires explicit interactive permission or an allow rule.";
    audit({
      tool: "bash",
      decision: "deny_no_ui",
      cwd: ctx.cwd,
      command,
      reason,
    });
    return { block: true, reason };
  }

  const result = await askScrollablePermission(
    pi,
    ctx,
    {
      actor: { kind: "main" },
      toolName: "bash",
      input,
      cwd: ctx.cwd,
      toolCallId: ctx.toolCallId,
    },
    "Allow bash command?",
    reasonPrefix(input) + `pi wants to run this shell command.\n\n${command}`,
    {
      toolName: "bash",
      suggestedRule: { command: exactPattern(command) },
      subject: command,
    },
    undefined,
    command,
  );

  audit({
    tool: "bash",
    decision: result.decision,
    cwd: ctx.cwd,
    command,
    ...permissionResultAudit(result),
  });
  if (!result.allowed) return deniedResult("User denied bash command.", result);
}

async function handleSubagentPermission(
  input: SubagentInput,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult> {
  const decision = configuredDecision("subagent", input, ctx.cwd);
  const requestedRuntime = requiresSubagentRuntimeApproval(input);
  const configurationResult = await handleConfigurationDiagnostic(
    decision,
    ctx,
    pi,
  );
  if (configurationResult && configurationResult !== "allow_once")
    return configurationResult;
  if (decision.decision === "deny") return configuredDeny("subagent", ctx);

  const selection = await resolveChildRuntimeSelection(
    {
      ...(typeof input.account === "string" ? { account: input.account } : {}),
      ...(typeof input.model === "string" ? { model: input.model } : {}),
    },
    ctx.model,
  );
  if (requestedRuntime && !selection) {
    const reason =
      "Blocked subagent: selected account or model could not be resolved through account-switcher.";
    audit({
      tool: "subagent",
      decision: "deny_runtime_unavailable",
      cwd: ctx.cwd,
      reason,
    });
    return { block: true, reason };
  }
  if (selection) attachChildRuntimeSelection(input, selection);
  const requiresRuntimeApproval = selection !== undefined;

  if (decision.decision === "allow" && !requiresRuntimeApproval) {
    audit({ tool: "subagent", decision: "allow_pattern", cwd: ctx.cwd });
    return;
  }
  if (!ctx.hasUI) {
    const reason = requiresRuntimeApproval
      ? "Blocked subagent: selected account or model requires interactive approval."
      : "Blocked subagent: delegation requires explicit interactive permission or an allow rule.";
    audit({ tool: "subagent", decision: "deny_no_ui", cwd: ctx.cwd, reason });
    return { block: true, reason };
  }

  const result = await askScrollablePermission(
    pi,
    ctx,
    {
      actor: { kind: "main" },
      toolName: "subagent",
      input,
      cwd: ctx.cwd,
      toolCallId: ctx.toolCallId,
    },
    requiresRuntimeApproval
      ? "Allow subagent delegation with selected runtime?"
      : "Allow subagent delegation?",
    [
      "pi wants to delegate work to one or more child agents.",
      "",
      ...(selection
        ? [
            `Account: ${selection.descriptor.accountId}`,
            `Source: ${selection.descriptor.source}`,
            `Runtime: ${selection.descriptor.provider}/${selection.descriptor.modelId}`,
            "Later child tool actions require separate approval.",
            "",
          ]
        : []),
      "Child agents run in isolated Pi sessions. Depending on the selected agent, they may execute shell commands and modify files. Their nested tool calls do not pass through this parent permission prompt.",
      "",
      "Requested delegation:",
      compact(input, 8000),
    ].join("\n"),
    { toolName: "subagent", suggestedRule: {}, subject: "all subagent calls" },
  );

  audit({
    tool: "subagent",
    decision: result.decision,
    cwd: ctx.cwd,
    ...permissionResultAudit(result),
  });
  if (!result.allowed)
    return deniedResult("User denied subagent delegation.", result);
}

function customRuleDraft(input: unknown): PermissionRule | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return undefined;
  const fields = Object.keys(input).filter(
    (field) => field && !field.includes(".") && field !== "__proto__",
  );
  return fields.length
    ? Object.fromEntries(fields.map((field) => [field, "(?!)"]))
    : undefined;
}

async function handleUnknownToolPermission(
  toolName: string,
  input: unknown,
  ctx: PermissionContext,
  pi: ExtensionAPI,
): Promise<ToolCallEventResult> {
  const knownTool = pi.getAllTools().some((tool) => tool.name === toolName);
  const knownMcpTool = knownTool && toolName.startsWith("mcp__");
  if (knownTool) {
    const decision = configuredDecision(toolName, input, ctx.cwd);
    const configurationResult = await handleConfigurationDiagnostic(
      decision,
      ctx,
      pi,
    );
    if (configurationResult === "allow_once") return;
    if (configurationResult) return configurationResult;
    if (decision.decision === "deny") return configuredDeny(toolName, ctx);
    if (decision.decision === "allow") {
      audit({ tool: toolName, decision: "allow_pattern", cwd: ctx.cwd });
      return;
    }
  }

  if (!ctx.hasUI) {
    const reason = `Blocked ${toolName}: tool use requires explicit interactive permission or an allow rule.`;
    audit({ tool: toolName, decision: "deny_no_ui", cwd: ctx.cwd, reason });
    return { block: true, reason };
  }

  const draft = knownTool ? customRuleDraft(input) : undefined;
  const result = await askScrollablePermission(
    pi,
    ctx,
    {
      actor: { kind: "main" },
      toolName,
      input,
      cwd: ctx.cwd,
      toolCallId: ctx.toolCallId,
    },
    `Allow ${toolName}?`,
    [
      knownMcpTool
        ? "pi wants to call a known MCP tool without a matching permission rule."
        : "pi wants to call a tool without a specific permission rule.",
      "",
      `Tool: ${toolName}`,
      "",
      "Arguments:",
      compact(input, 8000),
    ].join("\n"),
    draft
      ? {
          toolName,
          suggestedRule: draft,
          subject: "filter calls to this tool",
          editOnly: true,
        }
      : undefined,
  );

  audit({
    tool: toolName,
    decision: result.decision,
    cwd: ctx.cwd,
    ...permissionResultAudit(result),
  });
  if (!result.allowed) return deniedResult(`User denied ${toolName}.`, result);
}

type RegistrationSteering = {
  recordSteering(id: string, text: string): boolean;
  discardSteering(id: string): boolean;
  trackPermissionPreview(id: string, review: PromptInteraction): number | null;
};

function registeredPermissionContext(
  context: PermissionContext,
  toolCallId: string,
  steering: RegistrationSteering,
): PermissionContext {
  return {
    ...context,
    toolCallId,
    recordNativeSteering: steering.recordSteering,
    discardNativeSteering: steering.discardSteering,
    trackNativePreview: steering.trackPermissionPreview,
  };
}

async function handleDeferredSubagentCall(
  event: ToolCallEvent,
  extensionContext: PermissionContext,
  pi: ExtensionAPI,
  steering: RegistrationSteering,
): Promise<ToolCallEventResult> {
  const ctx = registeredPermissionContext(
    extensionContext,
    event.toolCallId,
    steering,
  );
  if (isToolCallEventType<"subagent", SubagentInput>("subagent", event)) {
    return handleSubagentPermission(event.input, ctx, pi);
  }
  if (event.toolName !== "subagent-tool-request") {
    return { block: true, reason: "Invalid deferred subagent call." };
  }
  // The parent permission boundary authorizes this child-side bridge's payload.
  logSubagentDebug("bridge-hook-bypass", {
    toolName: event.toolName,
    input: event.input,
    mode: ctx.mode,
    hasUI: ctx.hasUI,
    hasCustomUI: typeof ctx.ui.custom === "function",
    result: undefined,
  });
  return undefined;
}

async function handleCompatibilityToolCall(
  event: any,
  extensionContext: PermissionContext,
  pi: ExtensionAPI,
  steering: RegistrationSteering,
): Promise<ToolCallEventResult> {
  const ctx = registeredPermissionContext(
    extensionContext,
    event.toolCallId,
    steering,
  );
  if (
    event.toolName === "subagent" ||
    event.toolName === "subagent-tool-request"
  ) {
    return {
      block: true,
      reason: "Subagent authorization is unavailable through compatibility.",
    };
  }

  if (isToolCallEventType("read", event)) {
    return handleReadPermission(event.input, ctx, pi);
  }

  if (
    isToolCallEventType("grep", event) ||
    isToolCallEventType("find", event) ||
    isToolCallEventType("ls", event)
  ) {
    return handlePathPermission(event.toolName, event.input, ctx, pi);
  }

  if (
    isToolCallEventType("write", event) ||
    isToolCallEventType("edit", event)
  ) {
    return handleFileEditPermission(event.toolName, event.input, ctx, pi);
  }

  if (isToolCallEventType("bash", event)) {
    return handleBashPermission(event.input, ctx, pi);
  }

  if (event.toolName === "subagent_result") {
    // Rust only delegates result requests that may write a context export.
    return handleSubagentResultExportPermission(
      event.input as SubagentResultExportInput,
      ctx,
      pi,
    );
  }

  return handleUnknownToolPermission(event.toolName, event.input, ctx, pi);
}

function presentRegisteredPermissionReview(
  pi: ExtensionAPI,
  request: NativePermissionReview,
  context: PermissionContext,
  steering: RegistrationSteering,
  activation?: NativeReviewActivation,
): Promise<NativeReviewIntent | PermissionResult> {
  if (activation) {
    const { review } = request;
    const toolCallId =
      request.kind === "policy_warning" && !request.review.toolName
        ? undefined
        : review.toolCallId;
    return presentScrollablePermission(
      pi,
      context,
      review.title,
      review.body,
      undefined,
      request.kind === "destination" ? request.review.stickyHeader : undefined,
      activation.signal,
      toolCallId,
      request.kind === "bash"
        ? request.review.command
        : request.kind === "destination"
          ? request.review.previewText
          : undefined,
      activation,
    ).then(({ decision, steering }) => ({ decision, steering }));
  }
  const ctx: PermissionContext = {
    ...context,
    cwd: request.review.cwd,
    toolCallId: request.review.toolCallId,
    // Rust binds approved steering after validating the rich review outcome.
    recordNativeSteering: undefined,
    discardNativeSteering: undefined,
    trackNativePreview: steering.trackPermissionPreview,
  };
  const present = (
    target: ScrollablePermissionRequest,
    title: string,
    body: string,
    allowPattern?: AllowPatternOption,
    stickyHeader?: string,
    previewText?: string,
  ) =>
    askScrollablePermission(
      pi,
      ctx,
      target,
      title,
      body,
      allowPattern,
      stickyHeader,
      previewText,
    );
  if (request.kind === "policy_warning") {
    const { review } = request;
    return present(
      {
        actor: { kind: "main" },
        toolName: review.toolName ?? "permissions",
        input: { path: review.path, diagnostic: review.diagnostic },
        cwd: review.cwd,
        toolCallId: review.toolName ? review.toolCallId : undefined,
      },
      review.title,
      review.body,
    );
  }
  if (request.kind === "custom") {
    const { review } = request;
    return present(
      {
        actor: { kind: "main" },
        toolName: review.customTool,
        input:
          review.inputJson === undefined
            ? undefined
            : JSON.parse(review.inputJson),
        cwd: review.cwd,
        toolCallId: review.toolCallId,
      },
      review.title,
      review.body,
      review.ruleDraft === undefined
        ? undefined
        : {
            toolName: review.customTool,
            suggestedRule: review.ruleDraft,
            subject: "filter calls to this tool",
            editOnly: true,
          },
    );
  }
  if (request.kind === "bash") {
    const { review } = request;
    if (review.inputJson === undefined) {
      throw new Error("Bash permission review input is unavailable.");
    }
    return present(
      {
        actor: { kind: "main" },
        toolName: "bash",
        input: JSON.parse(review.inputJson),
        cwd: review.cwd,
        toolCallId: review.toolCallId,
      },
      review.title,
      review.body,
      {
        toolName: "bash",
        suggestedRule: { command: review.suggestedPattern },
        subject: review.command,
        subcommands: review.subcommands,
      },
      undefined,
      review.command,
    );
  }
  const { review } = request;
  const toolName = review.toolName ?? "write";
  return present(
    {
      actor: { kind: "main" },
      toolName,
      input: review.inputJson
        ? JSON.parse(review.inputJson)
        : { path: review.path },
      cwd: review.cwd,
      toolCallId: review.toolCallId,
    },
    review.title,
    review.body,
    {
      toolName,
      suggestedRule: { path: review.suggestedPattern },
      subject: review.path,
    },
    review.stickyHeader,
    review.previewText,
  );
}

export default function toolPermissionPolicy(pi: ExtensionAPI) {
  const steering = {
    recordSteering: (_id: string, _text: string): boolean => false,
    discardSteering: (_id: string): boolean => false,
    trackPermissionPreview: (
      _id: string,
      _review: PromptInteraction,
    ): number | null => null,
  };
  const registrationNodeHost = {
    ...nodeHost,
    environment: {
      ...nodeHost.environment,
      homedir: () =>
        permissionAuditHomeForTests ?? nodeHost.environment.homedir(),
    },
    time: {
      ...nodeHost.time,
      nowIso: () =>
        permissionAuditNowForTests?.().toISOString() ?? nodeHost.time.nowIso(),
    },
  };
  const nativeRegistration = registerNativeToolPermissionsCallbacks(
    pi,
    Object.assign(steering, {
      editPreflight: dryRunEdit,
      diffPreview: {
        generate: (before, after, contextLines) =>
          generateDiffString(before, after, contextLines).diff,
        render: (diff, path) => renderDiff(diff, { filePath: path }),
      },
      launchExternalEditor: (tui, path) =>
        launchExternalEditor(tui as TuiController, path),
      projectConfig: piProjectConfig,
      textRenderer: {
        renderText: (text, width) => new Text(text, 0, 0).render(width),
      },
      authorizeToolCall: (event, ctx) =>
        handleCompatibilityToolCall(
          event,
          ctx as PermissionContext,
          pi,
          steering,
        ),
      authorizeSubagentCall: (event, ctx) =>
        handleDeferredSubagentCall(event, ctx, pi, steering),
      presentPermissionReview: (review, ctx, activation) =>
        presentRegisteredPermissionReview(
          pi,
          review,
          ctx,
          steering,
          activation,
        ),
    } satisfies NativeRegistrationBridge),
    registrationNodeHost,
  );

  if (nativeRegistration.mode !== "native") {
    fatalNativeEngineUnavailable(nativeRegistration.reason);
  }

  if (!hasNativeRegistration(nativeRegistration, "tool_call")) {
    fatalNativeEngineUnavailable(
      "native registration is incomplete; missing tool_call",
    );
  }
}
