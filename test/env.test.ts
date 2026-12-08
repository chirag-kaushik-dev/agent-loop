import assert from "node:assert/strict";
import test from "node:test";
import { acceptedPushAnswer } from "../src/confirm.ts";
import { StartupError } from "../src/errors.ts";
import { pickFlag, resolveRepoSet } from "../src/env.ts";

test("a flag overrides the environment and the fallback", () => {
  assert.equal(pickFlag("cli-model", "env-model", "composer-2.5"), "cli-model");
  assert.equal(pickFlag("  main  ", "develop"), "main");
});

test("the environment is used when the flag is omitted", () => {
  assert.equal(pickFlag(undefined, "udaan", undefined), "udaan");
  assert.equal(pickFlag(undefined, "  5  ", "3"), "5");
});

test("the fallback is used when the flag and environment are empty", () => {
  assert.equal(pickFlag(undefined, undefined, "composer-2.5"), "composer-2.5");
  assert.equal(pickFlag(undefined, "  ", "3"), "3");
  assert.equal(pickFlag(undefined, undefined, undefined), undefined);
});

test("an empty flag does not fall through to the environment", () => {
  assert.equal(pickFlag("", "env-model", "composer-2.5"), "composer-2.5");
  assert.equal(pickFlag("   ", "env-repo"), undefined);
});

test("only y or yes accepts a push", () => {
  assert.equal(acceptedPushAnswer("y"), true);
  assert.equal(acceptedPushAnswer(" YES "), true);
  assert.equal(acceptedPushAnswer(""), false);
  assert.equal(acceptedPushAnswer("n"), false);
  assert.equal(acceptedPushAnswer("no"), false);
});

test("--repo and AGENT_LOOP_REPO select one repository", () => {
  assert.deepEqual(resolveRepoSet("/udaan", undefined, "/udaan,/milaap"), ["/udaan"]);
  assert.deepEqual(resolveRepoSet(undefined, "/udaan", "/udaan,/milaap"), ["/udaan"]);
  assert.throws(() => resolveRepoSet("/udaan,/milaap", undefined, undefined), StartupError);
  assert.throws(() => resolveRepoSet(undefined, "/udaan,/milaap", undefined), StartupError);
});

test("AGENT_LOOP_REPOS is the set when no single repository is set", () => {
  assert.deepEqual(resolveRepoSet(undefined, undefined, "/udaan, /milaap\n/aarakshan"), [
    "/udaan",
    "/milaap",
    "/aarakshan",
  ]);
  assert.throws(() => resolveRepoSet(undefined, "  ", ""), StartupError);
});
