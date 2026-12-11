import "../extensions/test-support/forbid-fetch.ts";
import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { Type } from "typebox";
import toolPermissions from "../extensions/tool-permissions/index.ts";

type Stream = ReturnType<NonNullable<ProviderConfig["streamSimple"]>>;
// Use the same pi-ai instance as the CLI, even when it is nested under Pi.
const resolveFrom = import.meta.resolve as (
  id: string,
  parent: string,
) => string;
const {
  createAssistantMessageEventStream,
}: {
  createAssistantMessageEventStream(): Stream;
} = await import(
  resolveFrom(
    "@earendil-works/pi-ai",
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  )
);

function requestedFixtureTool(text: string) {
  const request = /^fixture-tool (bash|edit|write) (\{[\s\S]*\})$/.exec(
    text.trim(),
  );
  if (!request) return undefined;
  const [, name, source] = request;
  const args: unknown = JSON.parse(source);
  if (!args || typeof args !== "object" || Array.isArray(args))
    return undefined;
  return { name, arguments: args as Record<string, unknown> };
}

export default function fixture(pi: ExtensionAPI) {
  toolPermissions(pi);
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
    // Cancel the real agent operation even while the custom review owns input.
    ctx.ui.onTerminalInput((data) => {
      if (data !== "\x07") return;
      ctx.abort();
      return { consume: true };
    });
  });
  pi.registerProvider("permissions-smoke", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "offline-fixture",
    api: "permissions-smoke",
    models: [
      {
        id: "fixture",
        name: "Permissions smoke fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16000,
        maxTokens: 1024,
      },
    ],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const review = last?.role === "user";
      const userText = !review
        ? ""
        : typeof last.content === "string"
          ? last.content
          : last.content
              .map((block) => (block.type === "text" ? block.text : ""))
              .join("\n");
      const requestedTool = requestedFixtureTool(userText);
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
      stream.push({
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
              ]
            : [
                {
                  type: "text",
                  text: steeringDeliveredOnce
                    ? "SMOKE_STEERING_DELIVERED_ONCE"
                    : readCompletion
                      ? `${readCompletion}_SUCCEEDED`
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
      });
      return stream;
    },
  });
}
