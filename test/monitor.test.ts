import assert from "node:assert/strict";
import test from "node:test";
import type { SDKMessage } from "@cursor/sdk";
import { Monitor, useColor, type LogOutput } from "../src/monitor.ts";

class Capture implements LogOutput {
  text = "";
  isTTY = false;
  write(chunk: string): void {
    this.text += chunk;
  }
}

function createMonitor(color: boolean): { out: Capture; monitor: Monitor } {
  const out = new Capture();
  const monitor = new Monitor(out, color, () => new Date(2026, 11, 8, 10, 15, 2));
  return { out, monitor };
}

test("streams text, thinking, tools, and usage with role labels", () => {
  const { out, monitor } = createMonitor(false);
  monitor.sdk("planner", plannerThink());
  monitor.sdk("planner", plannerText("Hello"));
  monitor.sdk("planner", plannerText(" world\nNext line"));
  monitor.sdk("planner", toolRunning());
  monitor.sdk("planner", toolDone());
  monitor.sdk("planner", usage());
  monitor.loop("round 1 verdict approve");
  monitor.close();

  const lines = out.text.trimEnd().split("\n");
  assert.match(lines[0] ?? "", /^10:15:02 planner +think +Looking at the fare$/);
  assert.match(lines[1] ?? "", /^10:15:02 planner +text +Hello world$/);
  assert.match(lines[2] ?? "", /^10:15:02 planner +text +Next line$/);
  assert.match(lines[3] ?? "", /tool +read · running · call-1 · \{"path":"cmd\/foo.go"\}/);
  assert.match(lines[4] ?? "", /read · completed · call-1/);
  assert.match(lines[4] ?? "", /package main/);
  assert.match(lines[5] ?? "", /usage +in 10 out 4 cacheRead 1 cacheWrite 0 total 14 reasoning 2/);
  assert.match(lines[6] ?? "", /loop +verdict +round 1 verdict approve/);
  assert.equal(out.text.includes("\u001b["), false);
});

test("colors roles and tool status when color is on", () => {
  const { out, monitor } = createMonitor(true);
  monitor.sdk("planner", toolRunning());
  monitor.sdk("planner", toolError());
  monitor.loop("round 1 verdict changes_requested");
  monitor.loop("pull request https://example.com/pr/1");
  monitor.close();

  assert.match(out.text, /\u001b\[36mplanner/);
  assert.match(out.text, /\u001b\[33mread · running/);
  assert.match(out.text, /\u001b\[31mread · error/);
  assert.match(out.text, /\u001b\[33mround 1 verdict changes_requested/);
  assert.match(out.text, /\u001b\[32mpull request/);
});

test("prompt events log a character count instead of the prompt body", () => {
  const { out, monitor } = createMonitor(false);
  const event: SDKMessage = {
    type: "user",
    agent_id: "planner-1",
    run_id: "run-1",
    message: { role: "user", content: [{ type: "text", text: "secret prompt body" }] },
  };
  monitor.sdk("planner", event);
  assert.match(out.text, /prompt {2} 18 chars/);
  assert.equal(out.text.includes("secret prompt body"), false);
});

test("useColor follows NO_COLOR, FORCE_COLOR, and the terminal", () => {
  const previousNoColor = process.env.NO_COLOR;
  const previousForce = process.env.FORCE_COLOR;
  try {
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    assert.equal(useColor({ isTTY: true }), true);
    assert.equal(useColor({ isTTY: false }), false);
    process.env.FORCE_COLOR = "1";
    assert.equal(useColor({ isTTY: false }), true);
    process.env.NO_COLOR = "1";
    assert.equal(useColor({ isTTY: true }), false);
  } finally {
    restoreEnv("NO_COLOR", previousNoColor);
    restoreEnv("FORCE_COLOR", previousForce);
  }
});

function plannerThink(): SDKMessage {
  return { type: "thinking", agent_id: "planner-1", run_id: "run-1", text: "Looking at the fare" };
}

function plannerText(text: string): SDKMessage {
  return {
    type: "assistant",
    agent_id: "planner-1",
    run_id: "run-1",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

function toolRunning(): SDKMessage {
  return {
    type: "tool_call",
    agent_id: "planner-1",
    run_id: "run-1",
    call_id: "call-1",
    name: "read",
    status: "running",
    args: { path: "cmd/foo.go" },
  };
}

function toolDone(): SDKMessage {
  return {
    type: "tool_call",
    agent_id: "planner-1",
    run_id: "run-1",
    call_id: "call-1",
    name: "read",
    status: "completed",
    args: { path: "cmd/foo.go" },
    result: { content: "package main" },
  };
}

function toolError(): SDKMessage {
  return {
    type: "tool_call",
    agent_id: "planner-1",
    run_id: "run-1",
    call_id: "call-2",
    name: "read",
    status: "error",
    result: { error: "missing" },
  };
}

function usage(): SDKMessage {
  return {
    type: "usage",
    agent_id: "planner-1",
    run_id: "run-1",
    usage: {
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
      totalTokens: 14,
      reasoningTokens: 2,
    },
  };
}

function restoreEnv(name: "NO_COLOR" | "FORCE_COLOR", value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
