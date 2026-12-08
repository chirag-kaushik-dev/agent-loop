import type { SDKMessage } from "@cursor/sdk";
import type { AgentRole } from "./types.js";

export type LogRole = AgentRole | "loop";

export interface LogOutput {
  write(chunk: string): void;
  isTTY?: boolean;
}

const ROLE_COLOR: Record<LogRole, string> = {
  planner: "36",
  executor: "32",
  reviewer: "35",
  loop: "34",
};

export class Monitor {
  private atLineStart = true;
  private openKind: string | undefined;

  constructor(
    private readonly out: LogOutput,
    private color: boolean,
    private readonly now: () => Date = () => new Date(),
  ) {}

  static forStream(out: LogOutput & { isTTY?: boolean }, options?: { color?: boolean }): Monitor {
    const color = options?.color ?? useColor(out);
    return new Monitor(out, color);
  }

  setColor(enabled: boolean): void {
    this.color = enabled;
  }

  loop(message: string): void {
    const kind = loopKind(message);
    this.line("loop", kind, message, statusColor(message));
  }

  note(role: AgentRole, kind: string, message: string, tone?: string): void {
    this.line(role, kind, message, tone);
  }

  fail(message: string): void {
    this.line("loop", "error", message, "31");
  }

  /** Multi-line text. Each line gets a prefix. Whitespace inside a line is kept. */
  block(role: LogRole, kind: string, text: string, tone?: string): void {
    this.writeBlock(role, kind, text, tone);
    this.finishLine();
  }

  sdk(role: AgentRole, event: SDKMessage): void {
    switch (event.type) {
      case "system":
        this.line(
          role,
          "system",
          `model ${event.model?.id ?? "default"}${event.tools?.length ? ` tools ${event.tools.join(", ")}` : ""}`,
        );
        return;
      case "status":
        this.line(role, "status", [event.status, event.message].filter(Boolean).join(" "), statusColor(event.status));
        return;
      case "thinking":
        this.writeBlock(role, "think", event.text, "2");
        if (event.thinking_duration_ms !== undefined) {
          this.line(role, "think", `${event.thinking_duration_ms}ms`, "2");
        }
        return;
      case "assistant":
        for (const block of event.message.content) {
          if (block.type === "text") this.writeBlock(role, "text", block.text);
          else this.line(role, "tool", `${block.name} call ${preview(block.input)}`, "33");
        }
        return;
      case "tool_call": {
        const bits = [event.name, event.status, event.call_id];
        if (event.args !== undefined) bits.push(preview(event.args, 500));
        if (event.result !== undefined) bits.push(preview(event.result, event.status === "error" ? 2000 : 1200));
        if (event.truncated?.args) bits.push("[args truncated]");
        if (event.truncated?.result) bits.push("[result truncated]");
        this.line(role, "tool", bits.join(" · "), toolColor(event.status));
        return;
      }
      case "task":
        this.line(role, "task", [event.status, event.text].filter(Boolean).join(" "));
        return;
      case "summary":
        this.line(
          role,
          "summary",
          event.fallback ? `${event.status} fallback` : event.status,
          event.status === "error" ? "31" : "36",
        );
        return;
      case "usage":
        this.line(role, "usage", formatUsage(event.usage), "2");
        return;
      case "user": {
        const chars = event.message.content.reduce((sum, block) => sum + block.text.length, 0);
        this.line(role, "prompt", `${chars} chars`, "2");
        return;
      }
      case "request":
        this.line(role, "request", event.request_id, "2");
        return;
      default:
        return;
    }
  }

  close(): void {
    if (!this.atLineStart) {
      this.out.write("\n");
      this.atLineStart = true;
    }
  }

  private line(role: LogRole, kind: string, message: string, tone?: string): void {
    this.finishLine();
    this.openKind = undefined;
    const text = message.replace(/\s+/g, " ").trim();
    if (!text) return;
    this.out.write(`${this.prefix(role, kind)}${tone ? this.paint(tone, text) : text}\n`);
  }

  private writeBlock(role: LogRole, kind: string, text: string, tone?: string): void {
    if (!text) return;
    const key = `${role}:${kind}`;
    if (this.openKind !== key) this.finishLine();
    this.openKind = key;
    const parts = text.split("\n");
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? "";
      const last = index === parts.length - 1;
      if (this.atLineStart && (part.length > 0 || !last)) {
        this.out.write(this.prefix(role, kind));
        this.atLineStart = false;
      }
      if (part) this.out.write(tone ? this.paint(tone, part) : part);
      if (!last) {
        this.out.write("\n");
        this.atLineStart = true;
      }
    }
  }

  private finishLine(): void {
    if (!this.atLineStart) {
      this.out.write("\n");
      this.atLineStart = true;
    }
  }

  private prefix(role: LogRole, kind: string): string {
    const time = this.paint("90", stamp(this.now()));
    const roleLabel = this.paint(ROLE_COLOR[role], pad(role, 8));
    const kindLabel = this.paint("1", pad(kind, 8));
    return `${time} ${roleLabel} ${kindLabel} `;
  }

  private paint(code: string, text: string): string {
    if (!this.color || !text) return text;
    return `\u001b[${code}m${text}\u001b[0m`;
  }
}

export function useColor(stream: { isTTY?: boolean }): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR === "0") return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(stream.isTTY);
}

function loopKind(message: string): string {
  if (message.includes("verdict")) return "verdict";
  if (message.includes("refusing") || message.includes("reverted")) return "git";
  if (message.startsWith("pull request")) return "pr";
  if (message.startsWith("stopped")) return "stop";
  if (/^(planner|executor|reviewer) /.test(message)) return "agent";
  if (message.startsWith("round")) return "round";
  if (message.startsWith("run ")) return "run";
  return "loop";
}

function statusColor(status: string): string | undefined {
  const value = status.toLowerCase();
  if (
    value.includes("error") ||
    value.includes("fail") ||
    value.includes("cancel") ||
    value.includes("refus") ||
    value.includes("did not approve")
  ) {
    return "31";
  }
  if (value.includes("changes_requested") || value.includes("expired") || value.includes("stopped")) return "33";
  if (value.includes("approve") || value.includes("finished") || value.includes("pull request")) return "32";
  if (value.includes("running") || value.includes("creating")) return "33";
  return undefined;
}

function toolColor(status: string): string {
  if (status === "error") return "31";
  if (status === "completed") return "32";
  return "33";
}

function formatUsage(usage: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
}): string {
  const parts = [
    `in ${usage.inputTokens}`,
    `out ${usage.outputTokens}`,
    `cacheRead ${usage.cacheReadTokens}`,
    `cacheWrite ${usage.cacheWriteTokens}`,
    `total ${usage.totalTokens}`,
  ];
  if (usage.reasoningTokens !== undefined) parts.push(`reasoning ${usage.reasoningTokens}`);
  return parts.join(" ");
}

function preview(value: unknown, limit = 400): string {
  const text = typeof value === "string" ? value : safeJson(value);
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= limit) return oneLine;
  return `${oneLine.slice(0, limit)}…`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function stamp(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width, " ");
}
