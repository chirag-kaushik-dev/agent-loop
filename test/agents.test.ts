import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { workspaceDirs } from "../src/agents.ts";

test("each agent gets its own rules directory and keeps the worktree as cwd", () => {
  const root = path.join("/roles");
  const plans = path.join("/plans");
  const planner = workspaceDirs(["/udaan", "/milaap"], "planner", root, plans);
  assert.equal(planner.cwd, "/udaan");
  assert.deepEqual(planner.dirs, ["/milaap", path.join(root, "planner"), plans]);

  const reviewer = workspaceDirs(["/udaan"], "reviewer", root, plans);
  assert.equal(reviewer.cwd, "/udaan");
  assert.deepEqual(reviewer.dirs, [path.join(root, "reviewer"), plans]);
});
