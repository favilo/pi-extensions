import { Text } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { BackgroundBashTask, BackgroundBashStatus } from "./lifecycle.ts";
import type { BackgroundBashOutput, CapturedStream } from "./output.ts";

function statusColor(
  status: BackgroundBashStatus,
): "success" | "error" | "warning" {
  switch (status) {
    case "completed":
      return "success";
    case "failed":
    case "cancelled":
    case "timed_out":
      return "error";
    default:
      return "warning";
  }
}

function elapsedSeconds(
  task: Pick<BackgroundBashTask, "startedAt" | "finishedAt">,
): number {
  const end = task.finishedAt ?? Date.now();
  return Math.max(0, Math.round((end - (task.startedAt ?? end)) / 1000));
}

function renderStream(
  label: string,
  stream: CapturedStream,
  theme: Theme,
): string[] {
  const lines: string[] = [theme.fg("dim", `${label}:`)];
  if (stream.text) {
    for (const line of stream.text
      .split("\n")
      .filter((l) => l.trim() || l === stream.text.split("\n").at(-1))) {
      lines.push(theme.fg("dim", line));
    }
  }
  if (stream.truncated) {
    lines.push(
      theme.fg(
        "warning",
        `[truncated: ${stream.totalLines} lines, ${stream.totalBytes} bytes]`,
      ),
    );
  }
  return lines;
}

function renderOutput(
  output: BackgroundBashOutput | undefined,
  theme: Theme,
): string[] {
  if (!output) return [];
  return [
    ...renderStream("stdout", output.stdout, theme),
    ...renderStream("stderr", output.stderr, theme),
  ];
}

/** Render an agent-flow monitor message with persistent attribution. */
export function renderBackgroundBashMonitorMessage(
  message: { content: string },
  _options: { expanded: boolean; outputPad: number },
  theme: Theme,
): Text {
  return new Text(
    theme.fg("accent", "background monitor") + " " + message.content,
    0,
    0,
  );
}

/** Compact render for a background bash launch call row. */
export function renderBackgroundBashLaunchCall(
  args: { command?: string; monitor?: boolean },
  theme: Theme,
  fullCommand = false,
): Text {
  const command = args.command ?? "";
  const firstLine = command.split("\n")[0] ?? "";
  const display = fullCommand
    ? command
    : firstLine.length > 77
      ? `${firstLine.slice(0, 77)}...`
      : firstLine;
  const labels = [theme.fg("accent", "background: true")];
  if (args.monitor === true) labels.push(theme.fg("accent", "monitor: true"));
  const commandLine = `${theme.fg("toolTitle", theme.bold("$ "))}${display}`;
  return new Text(`${labels.join(" ")}\n${commandLine}`, 0, 0);
}

/** Compact render for a background bash launch result row. */
export function renderBackgroundBashLaunchResult(
  details: BackgroundBashTask,
  options: { expanded: boolean },
  theme: Theme,
): Text {
  const color = statusColor(details.status);
  const elapsed = elapsedSeconds(details);
  let text = theme.fg(color, details.status);
  text += theme.fg("dim", ` (${elapsed}s)`);
  text += theme.fg("dim", ` ${details.id}`);
  if (details.exitCode !== undefined)
    text += theme.fg("dim", ` exit ${details.exitCode}`);

  if (options.expanded) {
    const outputLines = renderOutput(details.output, theme);
    if (outputLines.length > 0) text += `\n${outputLines.join("\n")}`;
  }
  return new Text(text, 0, 0);
}

type TaskOutputDetails = {
  found: true;
  id: string;
  output: Record<
    string,
    {
      lines: string[];
      offset: number;
      limit: number;
      nextOffset: number;
      totalLines: number;
    }
  >;
};

type TaskListDetails = { tasks: BackgroundBashTask[] };

/** Compact render for a bash_task lookup or cancel call row. */
export function renderBashTaskCall(
  args: { id?: string; action?: string },
  theme: Theme,
): Text {
  const id = args.id;
  const action = args.action ?? "status";
  const target = id ? ` ${theme.fg("accent", id)}` : "";
  return new Text(
    `${theme.fg("toolTitle", theme.bold("bash_task"))}${target} ${theme.fg("dim", action)}`,
    0,
    0,
  );
}

/** Compact render for a bash_task lookup, list, output, or cancel result row. */
export function renderBashTaskResult(
  details:
    | BackgroundBashTask
    | { found: false; id: string; status: string }
    | TaskOutputDetails
    | TaskListDetails,
  options: { expanded: boolean },
  theme: Theme,
): Text {
  if ("tasks" in details) {
    const rows = details.tasks.map(
      (task) =>
        `${theme.fg(statusColor(task.status), task.status)}${theme.fg("dim", ` ${task.id}`)}`,
    );
    return new Text(
      `${theme.fg("accent", `tasks (${details.tasks.length})`)}${rows.length ? `\n${rows.join("\n")}` : ""}`,
      0,
      0,
    );
  }
  if ("output" in details && "found" in details && details.found === true) {
    const rows = Object.entries(details.output).flatMap(([stream, value]) => [
      theme.fg("dim", `${stream} [${value.offset}..${value.nextOffset}):`),
      ...value.lines.map((line) => theme.fg("dim", line)),
    ]);
    return new Text(
      `${theme.fg("accent", `output ${details.id}`)}${rows.length ? `\n${rows.join("\n")}` : ""}`,
      0,
      0,
    );
  }
  if ("found" in details && details.found === false) {
    return new Text(theme.fg("error", `Task ${details.id} not found.`), 0, 0);
  }
  const task = details as BackgroundBashTask;
  const color = statusColor(task.status);
  let text = theme.fg(color, task.status);
  text += theme.fg("dim", ` ${task.id}`);
  if (task.exitCode !== undefined)
    text += theme.fg("dim", ` exit ${task.exitCode}`);

  if (options.expanded) {
    const outputLines = renderOutput(task.output, theme);
    if (outputLines.length > 0) text += `\n${outputLines.join("\n")}`;
  }
  return new Text(text, 0, 0);
}
