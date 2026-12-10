import type { CodeChange, PlanChange } from "./types.js";

const GIT_BAN =
  "Do not run git commit, git push, git reset, git checkout, or gh pr. Leave every change in the working tree. The orchestrator commits and opens the pull request.";

export function issueCheckPrompt(title: string, body: string, repos: string[]): string {
  return [
    scopeLine("planner", repos),
    "The base branch has already been pulled. These worktrees are that code.",
    "Read the repositories and decide whether the issue in the task is still present.",
    "Do not write a plan. Do not edit any file. Do not run shell commands.",
    GIT_BAN,
    "Reply with one JSON object and no markdown fence.",
    '{"exists":true,"summary":"where you looked and what you found"}',
    "exists is true only when the current code still has the problem the task describes.",
    "exists is false when the current code already matches the expected behavior, or the problem is not in this code.",
    "",
    `Task title: ${title}`,
    "",
    "Task:",
    body,
  ].join("\n");
}

export function issueCheckRetryPrompt(reason: string): string {
  return [
    "Your previous reply was not valid issue-check JSON.",
    `Problem: ${reason}`,
    "Reply with only the JSON object. Do not write a plan. Do not edit files.",
    '{"exists":true,"summary":"..."}',
  ].join("\n");
}

export function initialPlanPrompt(planPath: string, title: string, body: string, repos: string[]): string {
  return [
    scopeLine("planner", repos),
    "Read each selected repository before you write, especially docs/.",
    planInstruction(planPath),
    "Do not edit any other file. Do not run shell commands.",
    GIT_BAN,
    "",
    "The plan must contain these sections:",
    "## Problem",
    "## Approach",
    "## Files to change",
    "## Test plan",
    "## Review log",
    "",
    "Under Problem, restate the task and the expected result. If the task states the result, use it. If it does not, infer it and mark it as inferred.",
    "Under Approach, name the docs you read. List critical behavior other features rely on that this change can break, and mark each item for a careful change and a double review.",
    "Under Test plan, name go test for the packages that contain the files you change. Do not name the full service suite.",
    'Start Review log with "No review yet."',
    "",
    `Task title: ${title}`,
    "",
    "Task:",
    body,
  ].join("\n");
}

export function revisePlanPrompt(planPath: string, changes: PlanChange[], round: number, repos: string[]): string {
  const lines = changes.map((change) => `- [${change.section}] ${change.change}`);
  return [
    scopeLine("planner", repos),
    planInstruction(planPath),
    "Do not edit source code. Do not run shell commands.",
    GIT_BAN,
    "",
    `Apply these plan changes from review round ${round}:`,
    ...lines,
    "",
    `Append a Review log entry for round ${round} that states what you changed in the plan.`,
  ].join("\n");
}

export function initialExecutePrompt(planPath: string, repos: string[]): string {
  return [
    scopeLine("executor", repos),
    `Read the repositories and the plan at ${planPath}, then implement the plan.`,
    "The plan is not in a service repository. Do not copy it into one.",
    "Preserve behavior the plan does not change. Reuse existing components instead of copying them.",
    "Run go test only for the packages you changed. Do not run the full service suite, and do not run tests in a repository you did not change.",
    "Do not edit the plan file.",
    GIT_BAN,
  ].join("\n");
}

export function reviseExecutePrompt(planPath: string, changes: CodeChange[], round: number, repos: string[]): string {
  const lines = changes.map((change) => `- ${change.path}: ${change.change}`);
  return [
    scopeLine("executor", repos),
    `The plan at ${planPath} may have been updated. Re-read it before editing.`,
    "Do not edit the plan file.",
    GIT_BAN,
    "",
    `Apply these code changes from review round ${round}:`,
    ...lines,
  ].join("\n");
}

export function reviewPrompt(
  planPath: string,
  plan: string,
  diff: string,
  checks: string,
  part?: { index: number; total: number },
  priorNotes?: string,
): string {
  const partLine =
    part && part.total > 1
      ? `This is review part ${part.index} of ${part.total}. Judge only the diff in this part. Earlier parts are summarized below. Later parts are reviewed after this one.`
      : "";
  return [
    "You are a read-only reviewer. Do not edit files and do not run shell commands.",
    "Reply with one JSON object and no markdown fence.",
    'verdict is "approve" or "changes_requested".',
    "When this diff implements the plan and does not contradict it, verdict is approve, with empty planChanges and codeChanges. The orchestrator then opens the pull request.",
    "Do not request another round for style, naming, extra tests, missing comments, an unchanged repository, a passed check, or work that is not in this diff.",
    "Request changes only when this diff misses the plan, contradicts the expected result, or breaks a behavior the plan says must stay the same.",
    "A number, calculation, or financial entity is a reason to request changes only when a figure in this diff contradicts the plan. A figure the plan does not mention is not a reason to reject.",
    ...(partLine ? [partLine] : []),
    "planChanges are updates the planner should make. codeChanges are updates the executor should make.",
    "Use empty arrays when you have no changes of that kind.",
    "",
    "Schema:",
    '{"verdict":"approve","summary":"...","planChanges":[{"section":"...","change":"..."}],"codeChanges":[{"path":"...","change":"..."}]}',
    "",
    `Plan file: ${planPath}`,
    "",
    "Plan:",
    plan,
    "",
    "Orchestrator checks:",
    checks || "(none)",
    "",
    ...(priorNotes ? [priorNotes, ""] : []),
    "Diff:",
    diff || "(no diff)",
  ].join("\n");
}

function scopeLine(role: "planner" | "executor", repos: string[]): string {
  if (repos.length <= 1) {
    const repo = repos[0] ? ` ${repos[0]}` : "";
    return `You are the ${role} for this repository${repo}.`;
  }
  return [`You are the ${role} for these repositories:`, ...repos.map((repo) => `- ${repo}`)].join("\n");
}

function planInstruction(planPath: string): string {
  return [
    `Create or replace only this file: ${planPath}`,
    "This file belongs in the agent-loop plans directory. Do not write it into a selected repository, and do not create docs/agent-loop.",
  ].join("\n");
}

export function reviewRetryPrompt(reason: string): string {
  return [
    "Your previous reply was not valid review JSON.",
    `Problem: ${reason}`,
    "Reply with only the JSON object. Do not use a markdown fence. Do not edit files.",
    '{"verdict":"approve" | "changes_requested","summary":"...","planChanges":[],"codeChanges":[]}',
  ].join("\n");
}
