import assert from "node:assert/strict";
import test from "node:test";
import { RunFailure } from "../src/errors.ts";
import { editorArgs, editorCommands, editorLaunchCommands, openInEditor } from "../src/open-editor.ts";

test("the plan opens at the first line in the current editor window", async () => {
  assert.deepEqual(editorCommands("cursor"), ["cursor"]);
  assert.deepEqual(editorCommands("  "), ["cursor", "code"]);
  assert.deepEqual(editorArgs("/work/docs/agent-loop/plan.md"), ["-r", "-g", "/work/docs/agent-loop/plan.md:1"]);

  const calls: Array<{ command: string; args: string[] }> = [];
  await openInEditor(
    "/work/docs/agent-loop/plan.md",
    async (command, args) => {
      calls.push({ command, args });
      return command === "code";
    },
    ["cursor", "code"],
  );
  assert.deepEqual(calls, [
    { command: "cursor", args: ["-r", "-g", "/work/docs/agent-loop/plan.md:1"] },
    { command: "code", args: ["-r", "-g", "/work/docs/agent-loop/plan.md:1"] },
  ]);
});

test("an installed Cursor app is used when the shell command is missing", () => {
  const bin = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor";
  assert.deepEqual(editorLaunchCommands("  ", [bin, "/missing"], (file) => file === bin), ["cursor", "code", bin]);
  assert.deepEqual(editorLaunchCommands("cursor", [bin], () => true), ["cursor"]);
});

test("a missing editor command does not continue to the question", async () => {
  await assert.rejects(
    () => openInEditor("/work/plan.md", async () => false, ["cursor", "code"]),
    (err: unknown) => err instanceof RunFailure && /editor tab/.test(err.message),
  );
});
