import assert from "node:assert/strict";
import test from "node:test";
import { confirmPlanEnabled, parseTestCommand } from "../src/env.ts";
import { applyOrchestratorGates } from "../src/gates.ts";
import { pathsOutsidePlan, plannedPaths } from "../src/plan-scope.ts";
import { redactSecretDiff, secretFindings } from "../src/secrets.ts";
import { discoverTestCommand, outputTail, testCommandsForChanges } from "../src/test-command.ts";
import { StartupError } from "../src/errors.ts";

const APPROVE = {
  verdict: "approve" as const,
  summary: "Ship it",
  planChanges: [],
  codeChanges: [],
};

test("secret findings name the rule and omit the value", () => {
  const findings = secretFindings('token := "AKIAIOSFODNN7EXAMPLE"\n');
  assert.deepEqual(findings, ["aws-access-key"]);
  assert.deepEqual(secretFindings("package main\n"), []);
  assert.deepEqual(secretFindings("-----BEGIN OPENSSH PRIVATE KEY-----\nabc"), ["private-key"]);
});

test("a diff hunk that contains a token is replaced with a note", () => {
  const diff = "diff --git a/main.go b/main.go\n+const key = \"AKIAIOSFODNN7EXAMPLE\"\n";
  const redacted = redactSecretDiff(diff);
  assert.match(redacted, /secret content omitted/);
  assert.equal(redacted.includes("AKIAIOSFODNN7EXAMPLE"), false);
});

test("files outside the plan are listed and the plan file is in scope", () => {
  const plan = "## Files to change\n\n- `main.go`\n- cmd/book/\n";
  assert.deepEqual(plannedPaths(plan), ["main.go", "cmd/book/"]);
  const outside = pathsOutsidePlan(plan, ["main.go", "cmd/book/fare.go", "other.go", "plans/plan.md"], "plans/plan.md");
  assert.deepEqual(outside, ["other.go"]);
});

test("a failing test or secret content overrides approve", () => {
  const gated = applyOrchestratorGates(APPROVE, {
    findings: [{ path: "main.go", rules: ["aws-access-key"] }],
    unbound: ["other.go"],
    tests: [{ repo: "/repo", command: "go test ./...", exitCode: 1, output: "FAIL" }],
  });
  assert.equal(gated.verdict, "changes_requested");
  assert.match(gated.summary, /aws-access-key/);
  assert.match(gated.summary, /other.go/);
  assert.match(gated.summary, /exited 1/);
  assert.equal(gated.summary.includes("AKIA"), false);
});

test("plan confirmation defaults to on", () => {
  assert.equal(confirmPlanEnabled(undefined, undefined, undefined), true);
  assert.equal(confirmPlanEnabled(undefined, undefined, "false"), false);
  assert.equal(confirmPlanEnabled(true, undefined, "false"), true);
  assert.equal(confirmPlanEnabled(true, true, "true"), false);
  assert.throws(() => confirmPlanEnabled(undefined, undefined, "maybe"), StartupError);
  assert.deepEqual(parseTestCommand("go test ./...", undefined), ["go", "test", "./..."]);
  assert.equal(parseTestCommand(undefined, "  "), undefined);
});

test("test command discovery prefers a Makefile target", async () => {
  const git = files({
    Makefile: "test:\n\tgo test ./...\n",
    "go.mod": "module example\n",
  });
  assert.deepEqual(await discoverTestCommand(git, "/repo"), ["make", "test"]);
  assert.equal(await discoverTestCommand(files({ "go.mod": "module example\n" }), "/repo"), null);
  assert.deepEqual(
    await discoverTestCommand(files({ "package.json": '{"scripts":{"test":"tsx --test"}}' }), "/repo"),
    ["npm", "test"],
  );
  assert.equal(await discoverTestCommand(files({}), "/repo"), null);
  assert.equal(outputTail("abcdef", 3), "def");
});

test("go tests cover only the packages that changed", () => {
  const plan = "plans/plan.md";
  const changed = [plan, "cmd/services/book/fare.go", "cmd/services/book/fare_test.go", "cmd/services/search/query.go", "README.md"];
  assert.deepEqual(testCommandsForChanges(changed, plan, { goModule: true }), [
    ["go", "test", "./cmd/services/book"],
    ["go", "test", "./cmd/services/search"],
  ]);
  assert.deepEqual(testCommandsForChanges([plan, "README.md"], plan, { goModule: true }), []);
  assert.deepEqual(testCommandsForChanges(changed, plan, { goModule: true, override: ["make", "test"] }), [["make", "test"]]);
  assert.deepEqual(testCommandsForChanges([plan], plan, { goModule: true, override: ["make", "test"] }), []);
});

function files(map: Record<string, string>) {
  return {
    async fileExists(_repo: string, rel: string): Promise<boolean> {
      return Object.prototype.hasOwnProperty.call(map, rel);
    },
    async readFile(_repo: string, rel: string): Promise<string> {
      return map[rel] ?? "";
    },
  };
}
