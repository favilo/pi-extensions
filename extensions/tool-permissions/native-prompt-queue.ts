import type {
  PermissionContext,
  PermissionResult,
  TuiController,
} from "./index.ts";
import { NATIVE_CONTRACT_VERSION } from "./native-contract.ts";
import type { NativeReviewIntent } from "./native-registration-loader.ts";
import type { NativeNodeHost } from "./node-host.ts";
import type { NativeProjectConfig } from "./pi-project-config.ts";
import {
  requireNativePackage,
  resolveNativePackagePath,
} from "./native-package.ts";

export const NATIVE_PROMPT_QUEUE_NONCE =
  "tool-permissions-prompt-queue" as const;

export enum PromptQueueDecision {
  Allow = "allow",
  Deny = "deny",
  Steer = "steer",
}

export type PromptQueueRequest = {
  version: typeof NATIVE_CONTRACT_VERSION;
  operation: "prompt_queue";
  nonce: string;
  toolCallId: string;
  sessionId?: string;
};

export type PromptResolution = {
  decision: PromptQueueDecision;
  steering?: string;
};

export type PromptQueueResult = {
  version: typeof NATIVE_CONTRACT_VERSION;
  operation: "prompt_queue";
  ok: boolean;
  nonce: string;
  toolCallId: string;
  decision: PromptQueueDecision;
  steering?: string;
};

export type PromptPresenter = (prompt: {
  toolCallId: string;
}) => PromptResolution | Promise<PromptResolution>;

type NativePromptQueueRequest = {
  version: number;
  operation: string;
  nonce: string;
  toolCallId: string;
  sessionId?: string;
};

type SteeringAction = "allow" | "deny" | "save_user" | "save_project";
export type RuleSaveIntent = "review" | "steering" | "edited" | "subcommands";
type RuleSaveOutcome =
  | "inactive"
  | "failed"
  | "untrusted"
  | "no_selection"
  | "allow_current"
  | "saved_for_future";
type PolicyScope = "user" | "project";
type PromptRuleSaveRequest = {
  cwd: string;
  scope: PolicyScope;
  tool: string;
  ruleJson?: string;
  subcommands?: string[];
};
export type PromptRuleSaveResult = {
  outcome: RuleSaveOutcome;
  destination?: string;
  count: number;
};
export type SteeringEditorMode = "plain" | "vim_insert" | "vim_normal";
type PromptStyle = "heading" | "muted" | "dim" | "success";
export type PromptInputAction =
  | "redraw"
  | "forward_to_editor"
  | "allow"
  | "deny"
  | "steer_allow"
  | "steer_deny"
  | "steer_save_user"
  | "steer_save_project"
  | "save_user"
  | "save_project"
  | "save_subcommands_user"
  | "save_subcommands_project"
  | "edit_user_rule"
  | "edit_project_rule";

type PromptKeys = {
  expand: boolean;
  tab: boolean;
  escape: boolean;
  approve: boolean;
  deny: boolean;
  saveUser: boolean;
  saveProject: boolean;
  editUserRule: boolean;
  editProjectRule: boolean;
  subcommands: boolean;
};

export type PresentedPermissionResult = PermissionResult | NativeReviewIntent;

type PromptInputHost = {
  decode(data: string): PromptKeys;
  editorMode(): SteeringEditorMode;
  cancelled(): boolean;
} & (
  | {
      dispatch(action: PromptInputAction, data: string, focused: boolean): void;
      activated?: never;
    }
  | { dispatch?: never; activated: ActivatedPromptHost }
);

/** Pi UI capabilities for Rust-owned registered reviews. */
type ActivatedPromptHost = {
  inlineExpansion?: Pick<
    PermissionContext["ui"],
    "getToolsExpanded" | "setToolsExpanded"
  >;
  redraw(): void;
  forwardToEditor(data: string, focused: boolean): void;
  steeringText(focused: boolean): string;
  finish(outcome: PresentedPermissionResult): void;
  persistence: {
    nodeHost: NativeNodeHost;
    projectConfig: NativeProjectConfig;
    report(
      intent: RuleSaveIntent,
      scope: PolicyScope,
      result: PromptRuleSaveResult,
    ): void;
  };
  editor: {
    launch(path: string): Promise<boolean>;
    report(message: string, level: "warning" | "error"): void;
  };
};

type PromptRenderModel = {
  title: string;
  callReference?: string;
  stickyHeader?: string;
  canSave?: boolean;
  editOnly?: boolean;
  publishedPreview: boolean;
  subcommands?: string[];
};

type LegacyPromptText = {
  styled(style: PromptStyle, text: string, width: number): string[];
  body(width: number): string[];
};

type PromptPainter = {
  editor(width: number): string[];
  editorMode(): SteeringEditorMode;
  hasMessage(): boolean;
} & (
  | LegacyPromptText
  | {
      text: {
        body: string;
        theme: object;
        wrap(text: string, width: number, continuationPrefix: string): string[];
      };
    }
);

type PromptBindings = {
  render(width: number): string[];
  handleInput(data: string): void;
};
type PromptSetup = (
  tui: TuiController,
  theme: unknown,
  keybindings: unknown,
  finish: (result: PresentedPermissionResult) => void,
) => PromptBindings;

export type PromptInteraction = {
  presentCustom(
    ui: PermissionContext["ui"],
    setup: PromptSetup,
    cancelled: () => boolean,
    subscribeCancellation?: (cancel: () => void) => () => void,
  ): Promise<PresentedPermissionResult>;
  createInputHandler(host: PromptInputHost): (data: string) => void;
  createRenderer(
    model: PromptRenderModel,
    painter: PromptPainter,
  ): (width: number) => string[];
  isOpen(): boolean;
  beginRuleEdit(): boolean;
  endRuleEdit(): void;
  persistRule(
    intent: RuleSaveIntent,
    request:
      PromptRuleSaveRequest | Pick<PromptRuleSaveRequest, "scope" | "ruleJson">,
    host: NativeNodeHost,
    project: NativeProjectConfig,
  ): PromptRuleSaveResult;
  togglePreview(): void;
  trackPreviewInSession(sessionId: string, toolCallId: string): number | null;
  subcommandsOpen(): boolean;
  openSubcommands(): boolean;
  closeSubcommands(): void;
  selectSubcommand(input: string): boolean;
  selectedSubcommandIndices(): number[];
  isSteering(): boolean;
  steeringSubmission(
    action: SteeringAction,
    message: string,
  ): { action: SteeringAction; message?: string } | undefined;
  navigateSteering(
    key: "tab" | "escape" | "input",
    mode: SteeringEditorMode,
  ): boolean;
  reviewDecision(
    approve: boolean,
    deny: boolean,
  ): PromptQueueDecision | undefined;
};

type FallbackPromptInteraction = PromptInteraction & {
  renderHints(
    editor: SteeringEditorMode,
    canSave: boolean,
    hasMessage: boolean,
  ): { navigation: string; approval: string; steering?: string };
};

type NativePromptQueue = {
  PromptInteraction: new (subcommandCount: number) => PromptInteraction;
  confirmPermission(
    ui: {
      confirm: (
        title: string,
        body: string,
        options: { signal: AbortSignal },
      ) => Promise<boolean>;
    },
    title: string,
    body: string,
    options: { signal: AbortSignal },
  ): Promise<PromptQueueDecision>;
  decidePrompt(
    request: NativePromptQueueRequest,
    present: (toolCallId: string) => Promise<PromptResolution>,
  ): Promise<PromptQueueResult>;
};

function failedResult(request: PromptQueueRequest): PromptQueueResult {
  return {
    version: NATIVE_CONTRACT_VERSION,
    operation: "prompt_queue",
    ok: false,
    nonce: request.nonce,
    toolCallId: request.toolCallId,
    decision: PromptQueueDecision.Deny,
  };
}

function isPromptDecision(value: unknown): value is PromptQueueDecision {
  return Object.values(PromptQueueDecision).includes(
    value as PromptQueueDecision,
  );
}

function isBoundResult(
  value: unknown,
  request: PromptQueueRequest,
): value is PromptQueueResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (
    result.version === NATIVE_CONTRACT_VERSION &&
    result.operation === "prompt_queue" &&
    result.ok === true &&
    result.nonce === request.nonce &&
    result.toolCallId === request.toolCallId &&
    isPromptDecision(result.decision) &&
    (result.steering === undefined || typeof result.steering === "string")
  );
}

function loadNativePromptQueue(): NativePromptQueue | undefined {
  const packagePath = resolveNativePackagePath();
  if (!packagePath) return undefined;
  try {
    const native = requireNativePackage(
      packagePath,
    ) as Partial<NativePromptQueue>;
    return typeof native.decidePrompt === "function"
      ? (native as NativePromptQueue)
      : undefined;
  } catch {
    return undefined;
  }
}

/** True when the loaded package can own prompt order. */
export function isNativePromptQueueLoaded(): boolean {
  return loadNativePromptQueue() !== undefined;
}

/** Own interaction state in WASM whenever the native queue is loaded. */
export function createPromptInteraction(
  subcommandCount: number,
): PromptInteraction {
  const native = loadNativePromptQueue();
  if (native) return new native.PromptInteraction(subcommandCount);

  // Hosts without the WASM queue still use the TypeScript presenter.
  let open = true;
  let steering = false;
  let ruleEditorOpen = false;
  let subcommandsOpen = false;
  const selected = Array.from({ length: subcommandCount }, () => true);
  const fallback: FallbackPromptInteraction = {
    async presentCustom(ui, setup, cancelled, subscribeCancellation) {
      const cancellation = { allowed: false, decision: "cancel" } as const;
      let unsubscribe: (() => void) | undefined;
      try {
        if (!open || cancelled()) return cancellation;
        if (!ui.custom) throw new Error("Custom Pi UI is unavailable.");
        return await ui.custom<PresentedPermissionResult>(
          (tui, theme, keys, finish) => {
            if (!open || cancelled()) {
              open = false;
              finish(cancellation);
              return { render: () => [], invalidate() {} };
            }
            const complete = (outcome: PresentedPermissionResult): void => {
              if (!open) return;
              open = false;
              finish(outcome);
            };
            unsubscribe = subscribeCancellation?.(() => complete(cancellation));
            if (!open || cancelled()) {
              complete(cancellation);
              return { render: () => [], invalidate() {} };
            }
            return {
              ...setup(tui, theme, keys, complete),
              focused: false,
              invalidate() {},
            };
          },
        );
      } finally {
        open = false;
        unsubscribe?.();
      }
    },
    createInputHandler(host) {
      return function (this: { focused?: boolean } | undefined, data) {
        if (!open || host.cancelled()) return;
        const keys = host.decode(data);
        if (!open || host.cancelled()) return;
        const action = routeFallbackInput(fallback, host, keys, data);
        if (action && open && !host.cancelled())
          host.dispatch?.(action, data, this?.focused === true);
      };
    },
    createRenderer(model, painter) {
      if (!("styled" in painter))
        throw new Error("Native prompt renderer is unavailable.");
      return createFallbackRenderer(this, model, painter);
    },
    isOpen: () => open,
    beginRuleEdit() {
      if (!open || steering || subcommandsOpen || ruleEditorOpen) return false;
      ruleEditorOpen = true;
      return true;
    },
    endRuleEdit() {
      ruleEditorOpen = false;
    },
    persistRule() {
      return { outcome: open ? "failed" : "inactive", count: 0 };
    },
    togglePreview() {},
    trackPreviewInSession: () => null,
    subcommandsOpen: () => subcommandsOpen,
    openSubcommands() {
      if (!open || steering || !selected.length) return false;
      subcommandsOpen = true;
      return true;
    },
    closeSubcommands() {
      subcommandsOpen = false;
    },
    selectSubcommand(input) {
      if (!open || !subcommandsOpen) return false;
      if (input === "a" || input === "A") {
        selected.fill(true);
        return true;
      }
      if (!/^[0-9]+$/.test(input)) return false;
      const index = Number(input) - 1;
      if (index < 0 || index >= selected.length) return false;
      selected[index] = !selected[index];
      return true;
    },
    selectedSubcommandIndices: () =>
      selected.flatMap((enabled, index) => (enabled ? [index] : [])),
    isSteering: () => steering,
    renderHints(editor, canSave, hasMessage) {
      if (!steering) {
        const save = canSave
          ? ` • Ctrl+A allow+save project • Ctrl+Shift+A allow+save user • Ctrl+E edit repo rule • Ctrl+Shift+E edit user rule${selected.length ? " • Ctrl+S subcommands" : ""}`
          : "";
        return {
          navigation: "Tab steering • Ctrl+D deny",
          approval: `Ctrl+Y allow once${save}`,
        };
      }
      const navigation =
        editor === "plain"
          ? "Esc exit steering • Ctrl+D deny+steer"
          : editor === "vim_insert"
            ? "Esc normal mode • Ctrl+D deny+steer"
            : "Tab exit steering • i/A insert mode • hjkl navigate • Ctrl+D deny+steer";
      return {
        navigation,
        approval: `Ctrl+Y allow once+steer${canSave ? " • Ctrl+A project-save+steer • Ctrl+Shift+A user-save+steer" : ""}`,
        steering: hasMessage
          ? "choose allow or deny"
          : editor === "plain"
            ? "type a message; Esc returns"
            : "type a message",
      };
    },
    steeringSubmission(action, message) {
      if (!open || !steering || (!message && action !== "deny")) return;
      return message ? { action, message } : { action };
    },
    navigateSteering(key, mode) {
      if (!open) return false;
      if (!steering) {
        steering = key === "tab";
        return false;
      }
      if (
        (key === "escape" && mode === "plain") ||
        (key === "tab" && mode === "vim_normal")
      ) {
        steering = false;
        return false;
      }
      return key !== "escape" || mode === "vim_insert";
    },
    reviewDecision(approve, deny) {
      if (!open) return undefined;
      if (approve) return PromptQueueDecision.Allow;
      if (deny) return PromptQueueDecision.Deny;
    },
  };
  return fallback;
}

function routeFallbackInput(
  interaction: PromptInteraction,
  host: PromptInputHost,
  keys: PromptKeys,
  data: string,
): PromptInputAction | undefined {
  if (keys.expand) {
    interaction.togglePreview();
    return "redraw";
  }
  if (interaction.isSteering()) {
    if (keys.approve) return "steer_allow";
    if (keys.saveUser) return "steer_save_user";
    if (keys.saveProject) return "steer_save_project";
    if (keys.deny) return "steer_deny";
    const mode = host.editorMode();
    if (!interaction.isOpen() || host.cancelled()) return;
    return interaction.navigateSteering(
      keys.escape ? "escape" : keys.tab ? "tab" : "input",
      mode,
    )
      ? "forward_to_editor"
      : "redraw";
  }
  if (interaction.subcommandsOpen()) {
    if (keys.escape) {
      interaction.closeSubcommands();
      return "redraw";
    }
    if (interaction.selectSubcommand(data)) return "redraw";
    if (keys.saveUser) return "save_subcommands_user";
    if (keys.saveProject) return "save_subcommands_project";
    return;
  }
  if (keys.tab) {
    interaction.navigateSteering("tab", "plain");
    return "redraw";
  }
  if (keys.approve) return "allow";
  if (keys.subcommands && interaction.openSubcommands()) return "redraw";
  if (keys.saveUser) return "save_user";
  if (keys.saveProject) return "save_project";
  if (keys.editUserRule)
    return interaction.beginRuleEdit() ? "edit_user_rule" : undefined;
  if (keys.editProjectRule)
    return interaction.beginRuleEdit() ? "edit_project_rule" : undefined;
  return keys.deny ? "deny" : "redraw";
}

function createFallbackRenderer(
  interaction: FallbackPromptInteraction,
  model: PromptRenderModel,
  painter: PromptPainter & LegacyPromptText,
): (width: number) => string[] {
  return (width) => {
    if (!interaction.isOpen()) return [];
    const styled = (style: PromptStyle, text: string) =>
      painter.styled(style, text, width);
    if (interaction.subcommandsOpen()) {
      const selected = new Set(interaction.selectedSubcommandIndices());
      return [
        ...styled("heading", "Subcommand Rule Saving Mode:"),
        ...(model.callReference ? styled("muted", model.callReference) : []),
        ...(model.subcommands ?? []).flatMap((command, index) =>
          styled(
            selected.has(index) ? "success" : "dim",
            `  ${selected.has(index) ? "[x]" : "[ ]"} ${index + 1}. ${command}`,
          ),
        ),
        "",
        ...styled(
          "dim",
          `1-${model.subcommands?.length ?? 0} toggle • a select all • Ctrl+A save project • Ctrl+Shift+A save user • Esc exit`,
        ),
      ];
    }
    const steering = interaction.isSteering();
    const hints = interaction.renderHints(
      steering ? painter.editorMode() : "plain",
      model.canSave ?? false,
      steering && painter.hasMessage(),
    );
    const contentWidth = Math.max(1, width - 2);
    return [
      ...styled("heading", model.title),
      ...(model.callReference ? styled("muted", model.callReference) : []),
      ...(model.stickyHeader ? styled("muted", model.stickyHeader) : []),
      "",
      ...(model.publishedPreview
        ? styled(
            "muted",
            "Review permission preview above in terminal scrollback.",
          )
        : painter.body(contentWidth)),
      "",
      ...(hints.steering
        ? [...painter.editor(contentWidth), ...styled("dim", hints.steering)]
        : []),
      ...styled("dim", hints.navigation),
      ...styled(
        "dim",
        hints.approval +
          (model.editOnly && !steering
            ? " • Ctrl+E edit repo rule • Ctrl+Shift+E edit user rule"
            : ""),
      ),
    ];
  };
}

/** Return no native promise only when the native queue itself is unavailable. */
export function confirmWithNative(
  ui: Parameters<NativePromptQueue["confirmPermission"]>[0],
  title: string,
  body: string,
  signal: AbortSignal,
): Promise<boolean> | undefined {
  const native = loadNativePromptQueue();
  if (!native) return undefined;
  return Promise.resolve()
    .then(() =>
      signal.aborted
        ? PromptQueueDecision.Deny
        : native.confirmPermission(ui, title, body, { signal }),
    )
    .then(
      (decision) => decision === PromptQueueDecision.Allow,
      () => false,
    );
}

/** Ask WASM to open one prompt and return that prompt's decision. */
export async function presentBoundPrompt(
  request: PromptQueueRequest,
  present: PromptPresenter,
): Promise<PromptQueueResult> {
  if (
    request.version !== NATIVE_CONTRACT_VERSION ||
    request.operation !== "prompt_queue" ||
    request.toolCallId.length === 0
  ) {
    return failedResult(request);
  }
  const native = loadNativePromptQueue();
  if (!native) return failedResult(request);
  try {
    const result = await native.decidePrompt(
      {
        version: request.version,
        operation: request.operation,
        nonce: request.nonce,
        toolCallId: request.toolCallId,
        sessionId: request.sessionId,
      },
      (toolCallId) => Promise.resolve(present({ toolCallId })),
    );
    return isBoundResult(result, request) ? result : failedResult(request);
  } catch {
    return failedResult(request);
  }
}
