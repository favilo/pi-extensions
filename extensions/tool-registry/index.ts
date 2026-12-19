import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { renderWithActivePermissionPreview } from "./active-permission-preview.ts";

export type RegisteredToolDefinition = ToolDefinition<any, any, any>;

const tools = new Map<string, RegisteredToolDefinition>();

export function publishToolDefinition(tool: RegisteredToolDefinition): void {
  tools.set(tool.name, tool);
}

export function unpublishToolDefinition(name: string): void {
  tools.delete(name);
}

export function getPublishedToolDefinitions(): RegisteredToolDefinition[] {
  return [...tools.values()];
}

/** Register a tool with Pi and make its callable definition available to subagents. */
export function registerPublishedTool<
  TParams extends ToolDefinition["parameters"],
  TDetails,
  TState,
>(
  pi: ExtensionAPI,
  tool: ToolDefinition<TParams, TDetails, TState> & {
    renderPendingPermission?: (
      ...args: [
        ...Parameters<
          NonNullable<ToolDefinition<TParams, TDetails, TState>["renderCall"]>
        >,
        preview: string,
        normal: Component,
      ]
    ) => Component;
  },
): void {
  const original: ToolDefinition<TParams, TDetails, TState> = tool;
  publishToolDefinition(original);
  const { renderPendingPermission, ...definition } = tool;
  const renderCall = definition.renderCall;
  if (!renderCall || !renderPendingPermission) {
    pi.registerTool(definition);
    return;
  }
  pi.registerTool({
    ...definition,
    renderCall(args, theme, context) {
      if (!context?.toolCallId) return renderCall(args, theme, context);
      return renderWithActivePermissionPreview(
        context,
        (lastComponent) =>
          renderCall(args, theme, { ...context, lastComponent }),
        (preview, normal) =>
          renderPendingPermission(args, theme, context, preview, normal),
      );
    },
  });
}
