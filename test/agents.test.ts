import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { workspaceDirs } from "../src/agents.ts";

test("each agent gets its own rules directory and keeps the worktree as cwd", () => {
  const root = path.join("/roles");
  const planner = workspaceDirs(["/udaan", "/milaap"], "planner", root);
  assert.equal(planner.cwd, "/udaan");
  assert.deepEqual(planner.dirs, ["/milaap", path.join(root, "planner")]);

  const reviewer = workspaceDirs(["/udaan"], "reviewer", root);
  assert.equal(reviewer.cwd, "/udaan");
  assert.deepEqual(reviewer.dirs, [path.join(root, "reviewer")]);
});
