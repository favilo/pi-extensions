import "../extensions/test-support/forbid-fetch.ts";
import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { realpathSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import toolPermissions from "../extensions/tool-permissions/index.ts";

type Stream = ReturnType<NonNullable<ProviderConfig["streamSimple"]>>;
type DoneEvent = Extract<Parameters<Stream["push"]>[0], { type: "done" }>;
// Resolve from the actual running CLI, not the checkout's bundled version.
const resolveFrom = import.meta.resolve as (
  specifier: string,
  parent: string,
) => string;
const piEntry = pathToFileURL(realpathSync(process.argv[1])).href;
const {
  createAssistantMessageEventStream,
}: {
  createAssistantMessageEventStream(): Stream;
} = await import(resolveFrom("@earendil-works/pi-ai", piEntry));
const { matchesKey }: typeof import("@earendil-works/pi-tui") =
  await import(resolveFrom("@earendil-works/pi-tui", piEntry));

const SMOKE_HELP = [
  'Offline Pi fixture. Type `fixture-tool TOOL_NAME {"argument":"value"}` to call a loaded tool.',
  "",
  "```",
  'fixture-tool write {"path":"write-demo.txt","content":"first line\\nsecond line\\n"}',
  'fixture-tool edit {"path":"edit-demo.txt","edits":[{"oldText":"before edit","newText":"first line\\nsecond line"}]}',
  'fixture-tool bash {"command":"printf first\\nprintf second","background":true}',
  "fixture-queued-bash",
  "fixture-long-bash-review",
  "```",
  "`fixture-queued-bash` shows both Bash calls before you answer the first prompt.",
  "Ctrl+Y allows a pending review once; Ctrl+D denies it. Type `help` to see these examples again.",
].join("\n");

function requestedFixtureTool(text: string) {
  const request = /^fixture-tool ([\w.:-]+) (\{[\s\S]*\})$/.exec(text.trim());
  if (!request) return undefined;
  const [, name, source] = request;
  try {
    const args: unknown = JSON.parse(source);
    if (!args || typeof args !== "object" || Array.isArray(args))
      return undefined;
    return { name, arguments: args as Record<string, unknown> };
  } catch {
    return undefined;
  }
}

function registerPermissionSmokeTools(pi: ExtensionAPI) {
  toolPermissions(pi);
  pi.registerTool({
    name: "permission_smoke_custom",
    label: "Permission smoke custom tool",
    description:
      "Return a fixed result for the custom permission rule smoke test.",
    parameters: Type.Object({ query: Type.String() }),
    async execute() {
      return {
        content: [{ type: "text", text: "CUSTOM_SMOKE_EXECUTED" }],
        details: {},
      };
    },
  });
  pi.registerTool({
    name: "subagent_result",
    label: "subagent_result",
    description: "Write the fixed context smoke fixture after authorization.",
    parameters: Type.Object({ id: Type.String(), full_context: Type.String() }),
    async execute(_toolCallId, params) {
      await writeFile(params.full_context, "fixture context\n", { flag: "wx" });
      return {
        content: [
          {
            type: "text",
            text: params.full_context.endsWith("warning-export.json")
              ? "SMOKE_WARNING_EXPORT_WRITTEN"
              : "SMOKE_EXPORT_WRITTEN",
          },
        ],
        details: {},
      };
    },
  });
  pi.on("session_start", (_event, ctx) => {
    // The smoke sends F12 directly to exercise a host abort while the review owns input.
    ctx.ui.onTerminalInput((data) => {
      if (!matchesKey(data, "f12")) return;
      ctx.abort();
      return { consume: true };
    });
  });
}

function streamQueuedBash(stream: Stream, message: DoneEvent["message"]): void {
  stream.push({ type: "start", partial: { ...message, content: [] } });
  for (const [contentIndex, block] of message.content.entries()) {
    const partial = {
      ...message,
      content: message.content.slice(0, contentIndex + 1),
    };
    if (block.type === "text") {
      stream.push({ type: "text_start", contentIndex, partial });
      stream.push({
        type: "text_delta",
        contentIndex,
        delta: block.text,
        partial,
      });
      stream.push({
        type: "text_end",
        contentIndex,
        content: block.text,
        partial,
      });
    } else if (block.type === "toolCall") {
      stream.push({ type: "toolcall_start", contentIndex, partial });
      stream.push({
        type: "toolcall_delta",
        contentIndex,
        delta: JSON.stringify(block.arguments),
        partial,
      });
      stream.push({
        type: "toolcall_end",
        contentIndex,
        toolCall: block,
        partial,
      });
    }
  }
}

function recordToolContext(pi: ExtensionAPI, path: string) {
  let recorded = false;
  pi.on("tool_call", (_event, ctx) => {
    if (recorded) return;
    recorded = true;
    writeFileSync(
      path,
      JSON.stringify({
        mode: ctx.mode,
        hasUI: ctx.hasUI,
        hasDirectSessionId:
          "sessionId" in ctx &&
          typeof ctx.sessionId === "string" &&
          ctx.sessionId.length > 0,
        hasManagerSessionId: Boolean(ctx.sessionManager?.getSessionId()),
        hasConfirm: typeof ctx.ui.confirm === "function",
        hasCustom: typeof ctx.ui.custom === "function",
      }),
    );
  });
}

export default function fixture(pi: ExtensionAPI) {
  const probe = process.env.PI_PERMISSION_CONTEXT_PROBE;
  if (probe) recordToolContext(pi, probe);
  const manual = process.env.PI_SMOKE_USE_CONFIGURED_EXTENSIONS === "1";
  if (manual) {
    pi.on("session_start", () => {
      pi.sendMessage(
        { customType: "pi-smoke-help", content: SMOKE_HELP, display: true },
        { triggerTurn: false },
      );
    });
  } else {
    registerPermissionSmokeTools(pi);
  }
  const provider = manual ? "pi-smoke" : "permissions-smoke";
  pi.registerProvider(provider, {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "offline-fixture",
    api: provider,
    models: [
      {
        id: "fixture",
        name: "Pi smoke fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        // The manual fixture loads every configured plugin and skill. It does
        // not need automatic compaction to fit a real provider's context limit.
        contextWindow: manual ? 1_000_000 : 16_000,
        maxTokens: 1024,
      },
    ],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const userTurn = last?.role === "user";
      const userText = !userTurn
        ? ""
        : typeof last.content === "string"
          ? last.content
          : last.content
              .map((block) => (block.type === "text" ? block.text : ""))
              .join("\n");
      const requestedTool = requestedFixtureTool(userText);
      const queuedBash = userText.trim() === "fixture-queued-bash";
      const longBash = userText.trim() === "fixture-long-bash-review";
      // Pi presents background completion messages to the provider as user text.
      // They are notifications, not requests to launch the default Bash fixture.
      const backgroundCompletion =
        /^task bash-\S+ completed with status \S+$/.test(userText.trim());
      const review =
        userTurn &&
        !backgroundCompletion &&
        (!manual || requestedTool !== undefined || queuedBash || longBash);
      const exportContext = userText.includes("context export");
      const readPath = userText.includes("warning read")
        ? "warning-read.txt"
        : userText.includes("external read")
          ? "../external-read.txt"
          : undefined;
      const reason = review ? "toolUse" : "stop";
      const steeringTag =
        '<user-steering source="permission-prompt">\nSMOKE_APPROVED_STEERING\n</user-steering>';
      const steeringDeliveredOnce =
        last?.role === "toolResult" &&
        last.content.reduce(
          (count, block) =>
            count +
            (block.type === "text"
              ? block.text.split(steeringTag).length - 1
              : 0),
          0,
        ) === 1;
      const readCompletion =
        last?.role === "toolResult" &&
        ["SMOKE_WARNING_READ", "SMOKE_EXTERNAL_READ"].find((marker) =>
          last.content.some(
            (block) =>
              block.type === "text" && block.text.includes(`${marker}_CONTENT`),
          ),
        );
      const completion: DoneEvent = {
        type: "done",
        reason,
        message: {
          role: "assistant",
          content: review
            ? [
                { type: "text", text: "Fixture provider reached" },
                {
                  type: "toolCall",
                  id: `smoke-${context.messages.length}`,
                  name:
                    requestedTool?.name ??
                    (readPath
                      ? "read"
                      : exportContext
                        ? "subagent_result"
                        : "bash"),
                  arguments:
                    requestedTool?.arguments ??
                    (queuedBash
                      ? {
                          command:
                            "printf QUEUE_FIRST_HEAD\nprintf QUEUE_FIRST_TAIL",
                        }
                      : undefined) ??
                    (longBash
                      ? {
                          command: Array.from(
                            { length: 48 },
                            (_, index) =>
                              `printf LONG_REVIEW_${String(index + 1).padStart(2, "0")}`,
                          ).join("\n"),
                        }
                      : undefined) ??
                    (readPath
                      ? { path: readPath }
                      : exportContext
                        ? {
                            id: "smoke-child",
                            full_context: userText.includes("policy warning")
                              ? "@warning-export.json"
                              : "@context.json",
                          }
                        : {
                            command: [
                              ...Array.from(
                                { length: 12 },
                                (_, i) => `# fixture line ${i + 1}`,
                              ),
                              "touch smoke-tool-ran # SMOKE_PREVIEW",
                            ].join("\n"),
                          }),
                },
                ...(queuedBash
                  ? [
                      {
                        type: "toolCall" as const,
                        id: `smoke-${context.messages.length}-second`,
                        name: "bash",
                        arguments: {
                          command:
                            "printf QUEUE_SECOND_HEAD\nprintf QUEUE_SECOND_TAIL",
                        },
                      },
                    ]
                  : []),
              ]
            : [
                {
                  type: "text",
                  text: steeringDeliveredOnce
                    ? "SMOKE_STEERING_DELIVERED_ONCE"
                    : readCompletion
                      ? `${readCompletion}_SUCCEEDED`
                      : manual &&
                          userTurn &&
                          (userText.trim() === "help" ||
                            userText.trimStart().startsWith("fixture-tool"))
                        ? SMOKE_HELP
                        : "Fixture turn finished",
                },
              ],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: reason,
          timestamp: Date.now(),
        },
      };
      if (queuedBash && review) streamQueuedBash(stream, completion.message);
      stream.push(completion);
      return stream;
    },
  });
}
