import assert from "node:assert/strict";
import test from "node:test";
import { mergeReviews, parseReview, priorReviewNotes } from "../src/review.ts";

test("parses a bare review object", () => {
  const parsed = parseReview(
    JSON.stringify({
      verdict: "approve",
      summary: "Looks right",
      planChanges: [],
      codeChanges: [],
    }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.review.verdict, "approve");
  assert.equal(parsed.review.summary, "Looks right");
  assert.deepEqual(parsed.review.planChanges, []);
  assert.deepEqual(parsed.review.codeChanges, []);
});

test("parses fenced JSON and defaults missing arrays", () => {
  const parsed = parseReview('Here you go:\n```json\n{"verdict":"changes_requested","summary":"Fix tests"}\n```\n');
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.review.verdict, "changes_requested");
  assert.deepEqual(parsed.review.planChanges, []);
  assert.deepEqual(parsed.review.codeChanges, []);
});

test("parses plan and code changes", () => {
  const parsed = parseReview(
    '{"verdict":"changes_requested","summary":"needs work","planChanges":[{"section":"Test plan","change":"add a unit test"}],"codeChanges":[{"path":"cmd/foo.go","change":"handle empty input"}]}',
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.review.planChanges, [{ section: "Test plan", change: "add a unit test" }]);
  assert.deepEqual(parsed.review.codeChanges, [{ path: "cmd/foo.go", change: "handle empty input" }]);
});

test("rejects a missing or unknown verdict", () => {
  assert.equal(parseReview('{"summary":"x"}').ok, false);
  assert.equal(parseReview('{"verdict":"maybe"}').ok, false);
  assert.equal(parseReview("not json").ok, false);
  assert.equal(parseReview("").ok, false);
});

test("later parts receive the summary of the parts already reviewed", () => {
  const notes = priorReviewNotes([
    {
      index: 1,
      files: ["docs/plan.md"],
      review: { verdict: "approve", summary: "Plan matches the task.", planChanges: [], codeChanges: [] },
    },
  ]);
  assert.match(notes, /Previously reviewed parts/);
  assert.match(notes, /Part 1 \(docs\/plan.md\): approve — Plan matches the task\./);
  assert.equal(priorReviewNotes([]), "");
});

test("merges part reviews and lets one changes request decide the round", () => {
  const merged = mergeReviews([
    { verdict: "approve", summary: "plan file ok", planChanges: [], codeChanges: [] },
    {
      verdict: "changes_requested",
      summary: "nil check",
      planChanges: [],
      codeChanges: [{ path: "main.go", change: "handle nil" }],
    },
  ]);
  assert.equal(merged.verdict, "changes_requested");
  assert.match(merged.summary, /Part 1: plan file ok/);
  assert.match(merged.summary, /Part 2: nil check/);
  assert.equal(merged.codeChanges[0]?.path, "main.go");
});

test("rejects malformed change entries", () => {
  const parsed = parseReview('{"verdict":"approve","planChanges":[{"section":1,"change":"x"}]}');
  assert.equal(parsed.ok, false);
});
