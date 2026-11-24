import "../extensions/test-support/forbid-fetch.ts";
import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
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

export default function fixture(pi: ExtensionAPI) {
  toolPermissions(pi);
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
                  name: "bash",
                  arguments: {
                    command: [
                      ...Array.from(
                        { length: 12 },
                        (_, i) => `# fixture line ${i + 1}`,
                      ),
                      "touch smoke-tool-ran # SMOKE_PREVIEW",
                    ].join("\n"),
                  },
                },
              ]
            : [
                {
                  type: "text",
                  text: steeringDeliveredOnce
                    ? "SMOKE_STEERING_DELIVERED_ONCE"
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
