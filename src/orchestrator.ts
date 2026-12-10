import { randomUUID } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { RunFailure, StartupError } from "./errors.js";
import { applyOrchestratorGates, formatChecks, type ContentFinding } from "./gates.js";
import { guardHeads, isSecretPath, partitionChanges, splitDiff } from "./git.js";
import type { RunLock } from "./lock.js";
import { parseIssueCheck } from "./issue-check.js";
import { pathsOutsidePlan, sectionBody } from "./plan-scope.js";
import { buildPrBody } from "./pr.js";
import {
  initialExecutePrompt,
  initialPlanPrompt,
  issueCheckPrompt,
  issueCheckRetryPrompt,
  reviewPrompt,
  reviewRetryPrompt,
  reviseExecutePrompt,
  revisePlanPrompt,
} from "./prompts.js";
import { mergeReviews, parseReview, priorReviewNotes } from "./review.js";
import { loadRunState, saveRunState } from "./run-state.js";
import { secretFindings } from "./secrets.js";
import { changedGoFiles, discoverTestCommand, outputTail, testCommandsForChanges } from "./test-command.js";
import type {
  AgentFactory,
  AgentHandle,
  GitClient,
  Models,
  PrClient,
  Review,
  RunResult,
  RunState,
  TestEvidence,
} from "./types.js";

export interface OrchestratorDeps {
  agents: AgentFactory;
  git: GitClient;
  pr: PrClient;
  lock: RunLock;
  runsDir: string;
  log?: (message: string) => void;
  now?: () => Date;
  /** Asked once per repository, after the local commit and before push. */
  confirmPush: (input: { repo: string; branch: string; files: string[] }) => Promise<boolean>;
  /** When true (the default), the executor waits for a terminal yes after the plan is written. */
  confirmPlanEnabled: boolean;
  confirmPlan: (input: { planPath: string; file: string }) => Promise<boolean>;
  /** Directory for plan files. This is agent-loop/plans, not a service checkout. */
  plansDir: string;
  /** When set, every repository runs this instead of a discovered command. */
  testCommand?: string[];
}

export interface StartRunInput {
  repos: string[];
  taskTitle: string;
  taskBody: string;
  base?: string;
  maxRounds: number;
  models: Models;
}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "task";
}

export function planRelPath(date: Date, title: string): string {
  const day = date.toISOString().slice(0, 10);
  return path.posix.join("plans", `${day}-${slugify(title)}.md`);
}

/** Absolute path of a plan stored under agent-loop/plans. */
export function planFile(plansDir: string, planPath: string): string {
  return path.join(plansDir, path.basename(planPath));
}

/** `fix/` for a bug, `feat/` for a task. A missing type is a task. */
export function branchName(title: string, body: string): string {
  const prefix = taskKind(body) === "bug" ? "fix" : "feat";
  return `${prefix}/${slugify(title)}`;
}

function taskKind(body: string): "bug" | "task" {
  const token = sectionBody(body, "Type")
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase().replace(/^`+|`+$/g, "").replace(/\.$/, ""))
    .find((line) => line === "bug" || line === "task");
  return token === "bug" ? "bug" : "task";
}

export function parseTask(markdown: string): { title: string; body: string } {
  const trimmed = markdown.trim();
  if (!trimmed) throw new StartupError("task file is empty");
  const lines = trimmed.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => line.startsWith("# "));
  if (headingIndex === -1) {
    return { title: lines[0].trim(), body: lines.slice(1).join("\n").trim() || lines[0].trim() };
  }
  const title = lines[headingIndex].slice(2).trim();
  if (!title) throw new StartupError("task heading is empty");
  const bodyLines = lines.filter((_, index) => index !== headingIndex);
  return { title, body: bodyLines.join("\n").trim() || title };
}

export async function startRun(input: StartRunInput, deps: OrchestratorDeps): Promise<RunResult> {
  const origins = [...new Set(input.repos.map((repo) => path.resolve(repo)))];
  if (origins.length === 0) throw new StartupError("no repositories selected");
  if (!Number.isInteger(input.maxRounds) || input.maxRounds < 1) {
    throw new StartupError("--max-rounds must be a positive integer");
  }

  await deps.pr.assertAuth();
    const requested = input.base?.trim() || (await deps.git.defaultBranch(origins[0] ?? ""));
    const base = requested.replace(/^origin\//, "");
  const branch = branchName(input.taskTitle, input.taskBody);
  const runId = randomUUID();
  const locked: string[] = [];
  const created: Array<{ origin: string; worktree: string }> = [];
  let started = false;
  try {
    for (const origin of origins) {
      await deps.lock.acquire(origin, runId);
      locked.push(origin);
      if (await deps.git.branchExists(origin, branch)) {
        throw new StartupError(`branch already exists: ${branch} in ${origin}`);
      }
    }

    const worktrees: string[] = [];
    const baseShas: Record<string, string> = {};
    for (let index = 0; index < origins.length; index += 1) {
      const origin = origins[index] ?? "";
      const worktree = worktreePath(deps.runsDir, runId, index, origin);
      const startPoint = await deps.git.pullBase(origin, base);
      baseShas[origin] = await deps.git.revParse(origin, startPoint);
      deps.log?.(`pulled ${startPoint} in ${origin}`);
      await deps.git.addWorktree(origin, worktree, branch, startPoint);
      created.push({ origin, worktree });
      worktrees.push(worktree);
    }

    const now = (deps.now ?? (() => new Date()))();
    const state: RunState = {
      runId,
      repo: worktrees[0] ?? "",
      repos: worktrees,
      origins,
      base,
      baseShas,
      branch,
      planPath: planRelPath(now, input.taskTitle),
      taskTitle: input.taskTitle,
      taskBody: input.taskBody,
      round: 0,
      maxRounds: input.maxRounds,
      models: input.models,
      status: "running",
      pushed: false,
      pushedRepos: [],
      prUrls: [],
    };
    started = true;
    return await execute(state, deps, false, locked);
  } catch (err) {
    if (!started) {
      for (const item of created.reverse()) {
        await deps.git.removeWorktree(item.origin, item.worktree).catch(() => undefined);
      }
      for (const origin of locked) await deps.lock.release(origin);
    }
    throw err;
  }
}

export async function resumeRun(runId: string, deps: OrchestratorDeps): Promise<RunResult> {
  const state = await loadRunState(deps.runsDir, runId);
  if (state.status === "approved" && state.prUrls.length > 0) {
    const urls = state.prUrls.map((entry) => entry.url).join(", ");
    deps.log?.(`pull request already opened: ${urls}`);
    return approved(state);
  }
  if (state.status === "exhausted") {
    return {
      status: "exhausted",
      runId: state.runId,
      branch: state.branch,
      planPath: state.planPath,
      review: state.lastReview,
    };
  }
  if (state.status === "issue_absent") {
    deps.log?.("issue was not in the pulled code; run already stopped");
    return issueAbsent(state);
  }

  await deps.pr.assertAuth();
  const isolated = (state.origins?.length ?? 0) > 0;
  const locked = isolated ? (state.origins ?? []) : state.repos;
  let started = false;
  try {
    for (const origin of locked) await deps.lock.acquire(origin, state.runId);
    if (isolated) {
      for (let index = 0; index < (state.origins ?? []).length; index += 1) {
        const origin = state.origins?.[index] ?? "";
        const worktree = state.repos[index];
        if (!worktree) throw new StartupError(`worktree missing for ${origin}`);
        if (!(await deps.git.branchExists(origin, state.branch))) {
          throw new StartupError(`branch ${state.branch} is missing in ${origin}`);
        }
        if (!(await deps.git.isWorktree(worktree))) {
          await deps.git.attachWorktree(origin, worktree, state.branch);
        }
      }
    } else {
      for (const repo of state.repos) {
        if (!(await deps.git.branchExists(repo, state.branch))) {
          throw new StartupError(`branch ${state.branch} is missing in ${repo}`);
        }
        await deps.git.checkout(repo, state.branch);
      }
    }
    started = true;
    return await execute(state, deps, true, locked);
  } catch (err) {
    if (!started) {
      for (const origin of locked) await deps.lock.release(origin);
    }
    throw err;
  }
}

async function execute(
  state: RunState,
  deps: OrchestratorDeps,
  resume: boolean,
  locked: string[],
): Promise<RunResult> {
  const log = deps.log ?? (() => {});
  const opened: AgentHandle[] = [];
  const planAbs = planFile(deps.plansDir, state.planPath);
  await mkdir(deps.plansDir, { recursive: true });
  await saveRunState(deps.runsDir, state);
  try {
    const planner = await openAgent(deps, state, "planner", resume);
    opened.push(planner);
    let executor: AgentHandle | undefined;
    let reviewer: AgentHandle | undefined;
    if (resume && state.executorAgentId) {
      executor = await openAgent(deps, state, "executor", true);
      opened.push(executor);
    }
    if (resume && state.reviewerAgentId) {
      reviewer = await openAgent(deps, state, "reviewer", true);
      opened.push(reviewer);
    }
    await saveRunState(deps.runsDir, state);
    log(`run ${state.runId} branch ${state.branch} repos ${state.repos.join(", ")}`);

    if (state.lastReview?.verdict === "approve") {
      const gated = await enforceGates(state, deps);
      if (gated.verdict === "approve") return finishPublish(state, deps);
      state.lastReview = gated;
      await saveRunState(deps.runsDir, state);
      log(`round ${state.round} verdict ${gated.verdict}`);
    }

    const startRound = state.round + 1;
    for (let round = startRound; round <= state.maxRounds; round += 1) {
      const previous = state.lastReview;
      const updatePlan = round === 1 || (previous?.planChanges.length ?? 0) > 0;
      const updateCode = round === 1 || (previous?.codeChanges.length ?? 0) > 0;
      log(`round ${round} start`);

      if (round === 1 && !state.issueChecked) {
        log("planner checking whether the issue is still in the pulled code");
        const finding = await requestIssueCheck(deps.git, state.repos, planner, state.taskTitle, state.taskBody, log);
        state.issueChecked = true;
        await saveRunState(deps.runsDir, state);
        log(finding.exists ? `issue still present: ${finding.summary}` : `issue not present: ${finding.summary}`);
        if (!finding.exists) {
          await discardRunBranches(state, deps);
          state.status = "issue_absent";
          await saveRunState(deps.runsDir, state);
          return issueAbsent(state);
        }
      }

      if (updatePlan && state.stagedRound !== round) {
        const prompt =
          round === 1
            ? initialPlanPrompt(planAbs, state.taskTitle, state.taskBody, state.repos)
            : revisePlanPrompt(planAbs, previous?.planChanges ?? [], round, state.repos);
        log(`planner ${round === 1 ? "writing" : "updating"} ${state.planPath}`);
        await runAgent(deps.git, state.repos, planner, prompt, "planner", log);
        if (!(await planExists(planAbs))) {
          throw new RunFailure(`planner did not write ${planAbs}`);
        }
        state.stagedRound = round;
        await saveRunState(deps.runsDir, state);
      }

      if (updatePlan && deps.confirmPlanEnabled && state.planConfirmedRound !== round) {
        const file = planAbs;
        const accepted = await deps.confirmPlan({ planPath: state.planPath, file });
        if (!accepted) {
          log("plan declined; executor was not started");
          await saveRunState(deps.runsDir, state);
          return planDeclined(state);
        }
        state.planConfirmedRound = round;
        await saveRunState(deps.runsDir, state);
      }

      if (updateCode) {
        if (!executor) {
          executor = await openAgent(deps, state, "executor", false);
          opened.push(executor);
          await saveRunState(deps.runsDir, state);
        }
        const prompt =
          round === 1
            ? initialExecutePrompt(planAbs, state.repos)
            : reviseExecutePrompt(planAbs, previous?.codeChanges ?? [], round, state.repos);
        log(`executor ${round === 1 ? "implementing" : "updating"} ${state.planPath}`);
        await runAgent(deps.git, state.repos, executor, prompt, "executor", log);
      }

      const plan = await readPlan(planAbs);
      const gate = await collectGate(state, deps, plan);
      state.testEvidence = gate.tests;
      const diff = await collectRepoDiffs(deps.git, state);
      if (!reviewer) {
        reviewer = await openAgent(deps, state, "reviewer", false);
        opened.push(reviewer);
        await saveRunState(deps.runsDir, state);
      }
      log(`reviewer reading ${state.planPath} in ${diff.parts.length} part${diff.parts.length === 1 ? "" : "s"}`);
      const checks = formatChecks(gate.tests, gate.findings, gate.unbound);
      const reviews: Review[] = [];
      const reviewed: Array<{ index: number; files: string[]; review: Review }> = [];
      for (let index = 0; index < diff.parts.length; index += 1) {
        const piece = diff.parts[index];
        if (!piece) continue;
        const part = { index: index + 1, total: diff.parts.length };
        log(`reviewer part ${part.index} of ${part.total}: ${piece.files.join(", ") || "(no files)"}`);
        const reviewPart = await requestReview(
          deps.git,
          state.repos,
          reviewer,
          planAbs,
          plan,
          piece.text,
          checks,
          priorReviewNotes(reviewed),
          part,
          log,
        );
        reviews.push(reviewPart);
        reviewed.push({ index: part.index, files: piece.files, review: reviewPart });
      }
      const review = applyOrchestratorGates(mergeReviews(reviews), gate);

      state.round = round;
      state.lastReview = review;
      state.status = "running";
      await saveRunState(deps.runsDir, state);
      log(`round ${round} verdict ${review.verdict}`);
      if (review.summary.trim()) log(review.summary);

      if (review.verdict === "approve") {
        return finishPublish(state, deps);
      }
    }

    state.status = "exhausted";
    await saveRunState(deps.runsDir, state);
    log(`stopped after ${state.maxRounds} rounds; branch ${state.branch} was not pushed`);
    return {
      status: "exhausted",
      runId: state.runId,
      branch: state.branch,
      planPath: state.planPath,
      review: state.lastReview,
    };
  } finally {
    for (const agent of opened.reverse()) {
      await agent.dispose();
    }
    for (const origin of locked) await deps.lock.release(origin);
  }
}

async function openAgent(
  deps: OrchestratorDeps,
  state: RunState,
  role: "planner" | "executor" | "reviewer",
  resume: boolean,
): Promise<AgentHandle> {
  const options = { repos: state.repos, model: state.models[role] };
  const existing =
    role === "planner" ? state.plannerAgentId : role === "executor" ? state.executorAgentId : state.reviewerAgentId;
  const handle =
    resume && existing
      ? await deps.agents.resume(role, existing, options)
      : await deps.agents.create(role, options);
  if (role === "planner") state.plannerAgentId = handle.agentId;
  if (role === "executor") state.executorAgentId = handle.agentId;
  if (role === "reviewer") state.reviewerAgentId = handle.agentId;
  deps.log?.(`${role} agent ${handle.agentId}`);
  return handle;
}

async function runAgent(
  git: GitClient,
  repos: string[],
  agent: AgentHandle,
  prompt: string,
  role: "planner" | "executor",
  log: (message: string) => void,
): Promise<void> {
  const reset = await guardHeads(git, repos, async () => {
    await agent.send(prompt);
  });
  if (reset.length > 0) log(`reverted ${role} commit in ${reset.join(", ")}; working tree kept`);
}

async function requestIssueCheck(
  git: GitClient,
  repos: string[],
  planner: AgentHandle,
  title: string,
  body: string,
  log: (message: string) => void,
): Promise<{ exists: boolean; summary: string }> {
  const first = await guardedSend(git, repos, planner, issueCheckPrompt(title, body, repos), log, "planner");
  const parsed = parseIssueCheck(first);
  if (parsed.ok) return parsed.check;
  log("planner retry; issue check was not JSON");
  const second = await guardedSend(git, repos, planner, issueCheckRetryPrompt(parsed.error), log, "planner");
  const retried = parseIssueCheck(second);
  if (!retried.ok) throw new RunFailure(`planner returned invalid issue-check JSON twice: ${retried.error}`);
  return retried.check;
}

async function requestReview(
  git: GitClient,
  repos: string[],
  reviewer: AgentHandle,
  planPath: string,
  plan: string,
  diff: string,
  checks: string,
  priorNotes: string,
  part: { index: number; total: number },
  log: (message: string) => void,
): Promise<Review> {
  const first = await guardedSend(git, repos, reviewer, reviewPrompt(planPath, plan, diff, checks, part, priorNotes), log);
  const parsed = parseReview(first);
  if (parsed.ok) return parsed.review;

  log("reviewer retry; previous reply was not JSON");
  const second = await guardedSend(git, repos, reviewer, reviewRetryPrompt(parsed.error), log);
  const retried = parseReview(second);
  if (!retried.ok) {
    throw new RunFailure(`reviewer returned invalid JSON twice: ${retried.error}`);
  }
  return retried.review;
}

async function guardedSend(
  git: GitClient,
  repos: string[],
  agent: AgentHandle,
  prompt: string,
  log: (message: string) => void,
  role: "planner" | "reviewer" = "reviewer",
): Promise<string> {
  let result = "";
  const reset = await guardHeads(git, repos, async () => {
    const outcome = await agent.send(prompt);
    result = outcome.result;
  });
  if (reset.length > 0) log(`reverted ${role} commit in ${reset.join(", ")}; working tree kept`);
  return result;
}

async function planExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function readPlan(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch {
    throw new RunFailure(`planner did not write ${file}`);
  }
}

async function collectRepoDiffs(git: GitClient, state: RunState): Promise<{ parts: ReturnType<typeof splitDiff> }> {
  const pieces: string[] = [];
  for (const repo of state.repos) {
    const diff = await git.collectDiff(repo, comparisonBase(state, repo));
    if (diff.trim()) pieces.push(`# ${repo}\n${diff}`);
  }
  return { parts: splitDiff(pieces.join("\n\n")) };
}

function described(body: string): string {
  return sectionBody(body, "Description") || body.trim() || "(none)";
}

async function publish(state: RunState, deps: OrchestratorDeps): Promise<"approved" | "unpushed"> {
  let declined = false;
  const plan = await readPlan(planFile(deps.plansDir, state.planPath));
  const failedTests = (state.testEvidence ?? []).filter((item) => item.exitCode !== 0);
  if (failedTests.length > 0) {
    throw new RunFailure(
      `refusing to open a pull request with failing tests: ${failedTests.map((item) => item.repo).join(", ")}`,
    );
  }
  const body = buildPrBody({
    title: state.taskTitle,
    description: described(state.taskBody),
    expected: sectionBody(state.taskBody, "Expected behavior") || "(not stated)",
    reviewVerdict: state.lastReview?.verdict ?? "approve",
    reviewSummary: state.lastReview?.summary ?? "",
    tests: state.testEvidence,
  });

  for (const repo of state.repos) {
    if (state.prUrls.some((entry) => entry.repo === repo)) continue;
    const origin = originOf(state, repo);
    if (!state.pushedRepos.includes(repo)) {
      const paths = partitionChanges(await deps.git.changedPaths(repo, comparisonBase(state, repo)));
      if (paths.blocked.length > 0) {
        deps.log?.(`refusing to stage secret paths in ${origin}: ${paths.blocked.join(", ")}`);
      }
      const findings = await findingsFor(deps.git, repo, paths.stage);
      if (findings.length > 0) {
        const described = findings.map((finding) => `${finding.path} (${finding.rules.join(", ")})`).join(", ");
        throw new RunFailure(`refusing to commit secret content in ${origin}: ${described}`);
      }
      const outside = pathsOutsidePlan(plan, paths.stage, state.planPath);
      if (outside.length > 0) {
        throw new RunFailure(`refusing to commit paths outside the plan in ${origin}: ${outside.join(", ")}`);
      }
      if (paths.stage.length > 0) {
        try {
          await deps.git.commit(repo, `agent-loop: ${state.taskTitle}`, paths.stage);
        } catch (err) {
          throw new RunFailure(`git commit failed in ${repo}: ${errorText(err)}`);
        }
      } else if ((await deps.git.commitsAhead(repo, comparisonBase(state, repo))) === 0) {
        if (paths.blocked.length > 0) {
          throw new RunFailure(`refusing to commit only secret paths in ${origin}`);
        }
        if (state.origins?.length) {
          await deps.git.removeWorktree(origin, repo).catch(() => undefined);
          await deps.git.deleteBranch(origin, state.branch);
        } else {
          await deps.git.checkout(repo, state.base);
          await deps.git.deleteBranch(repo, state.branch);
        }
        deps.log?.(`${origin} had no changes; branch removed`);
        continue;
      }
      const accepted = await deps.confirmPush({
        repo: origin,
        branch: state.branch,
        files: paths.stage,
      });
      if (!accepted) {
        declined = true;
        deps.log?.(`push declined for ${origin}; branch ${state.branch} left local`);
        continue;
      }
      try {
        await deps.git.push(repo);
      } catch (err) {
        throw new RunFailure(`git push failed in ${repo}: ${errorText(err)}`);
      }
      state.pushedRepos.push(repo);
      await saveRunState(deps.runsDir, state);
    }

    const prUrl = await deps.pr.create({
      repo,
      base: state.base,
      title: `agent-loop: ${state.taskTitle}`,
      body,
      draft: true,
    });
    state.prUrls.push({ repo, url: prUrl });
    deps.log?.(`pull request ${prUrl}`);
    await saveRunState(deps.runsDir, state);
  }

  if (declined || state.prUrls.length === 0) {
    state.pushed = false;
    state.status = "running";
    state.prUrl = state.prUrls[0]?.url;
    await saveRunState(deps.runsDir, state);
    if (!declined) throw new RunFailure("nothing to commit");
    return "unpushed";
  }
  state.pushed = true;
  state.status = "approved";
  state.prUrl = state.prUrls[0]?.url;
  await saveRunState(deps.runsDir, state);
  return "approved";
}

async function finishPublish(state: RunState, deps: OrchestratorDeps): Promise<RunResult> {
  const outcome = await publish(state, deps);
  if (outcome === "approved") await removeRunWorktrees(state, deps);
  if (outcome === "unpushed") {
    return {
      status: "unpushed",
      runId: state.runId,
      branch: state.branch,
      planPath: state.planPath,
      prUrl: state.prUrls[0]?.url,
      prUrls: state.prUrls.map((entry) => entry.url),
      review: state.lastReview,
    };
  }
  return approved(state);
}

function errorText(err: unknown): string {
  if (err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string" && err.stderr.trim()) {
    return err.stderr.trim();
  }
  return err instanceof Error ? err.message : String(err);
}

function issueAbsent(state: RunState): RunResult {
  return {
    status: "issue_absent",
    runId: state.runId,
    branch: state.branch,
    planPath: state.planPath,
    review: state.lastReview,
  };
}

async function discardRunBranches(state: RunState, deps: OrchestratorDeps): Promise<void> {
  const origins = state.origins ?? [];
  for (let index = 0; index < origins.length; index += 1) {
    const origin = origins[index];
    const worktree = state.repos[index];
    if (!origin || !worktree) continue;
    if (await deps.git.isWorktree(worktree)) await deps.git.removeWorktree(origin, worktree).catch(() => undefined);
    await deps.git.deleteBranch(origin, state.branch).catch(() => undefined);
  }
}

function planDeclined(state: RunState): RunResult {
  return {
    status: "plan_declined",
    runId: state.runId,
    branch: state.branch,
    planPath: state.planPath,
    review: state.lastReview,
  };
}

async function enforceGates(state: RunState, deps: OrchestratorDeps): Promise<Review> {
  const plan = await readPlan(planFile(deps.plansDir, state.planPath));
  const gate = await collectGate(state, deps, plan);
  state.testEvidence = gate.tests;
  const current = state.lastReview ?? {
    verdict: "approve",
    summary: "",
    planChanges: [],
    codeChanges: [],
  };
  return applyOrchestratorGates(current, gate);
}

async function collectGate(
  state: RunState,
  deps: OrchestratorDeps,
  plan: string,
): Promise<{ findings: ContentFinding[]; unbound: string[]; tests: TestEvidence[] }> {
  const findings: ContentFinding[] = [];
  const unbound: string[] = [];
  for (const repo of state.repos) {
    const changed = await deps.git.changedPaths(repo, comparisonBase(state, repo));
    findings.push(...(await findingsFor(deps.git, repo, changed)));
    const outside = pathsOutsidePlan(
      plan,
      changed.filter((file) => !isSecretPath(file)),
      state.planPath,
    );
    const label = originOf(state, repo);
    for (const file of outside) unbound.push(state.repos.length > 1 ? `${label}: ${file}` : file);
  }
  return { findings, unbound, tests: await collectTests(state, deps) };
}

async function findingsFor(git: GitClient, repo: string, paths: string[]): Promise<ContentFinding[]> {
  const findings: ContentFinding[] = [];
  for (const file of paths) {
    if (isSecretPath(file)) continue;
    if (!(await git.fileExists(repo, file))) continue;
    const rules = secretFindings(await git.readFile(repo, file));
    if (rules.length > 0) findings.push({ path: file, rules });
  }
  return findings;
}

async function collectTests(state: RunState, deps: OrchestratorDeps): Promise<TestEvidence[]> {
  const evidence: TestEvidence[] = [];
  for (const repo of state.repos) {
    const label = originOf(state, repo);
    const changed = await deps.git.changedPaths(repo, comparisonBase(state, repo));
    const goModule = await deps.git.fileExists(repo, "go.mod");
    let commands = testCommandsForChanges(changed, state.planPath, {
      goModule,
      override: deps.testCommand,
    });
    if (commands.length === 0 && changedGoFiles(changed, state.planPath).length > 0 && !goModule && !deps.testCommand) {
      const discovered = await discoverTestCommand(deps.git, repo);
      if (discovered) commands = [discovered];
    }
    if (commands.length === 0) {
      if (changedGoFiles(changed, state.planPath).length === 0) {
        deps.log?.(`tests ${label}: skipped, no code changes`);
      }
      continue;
    }
    for (const command of commands) {
      const rendered = command.join(" ");
      deps.log?.(`tests ${label}: ${rendered}`);
      const result = await deps.git.exec(repo, command);
      evidence.push({
        repo: label,
        command: rendered,
        exitCode: result.exitCode,
        output: outputTail(result.output),
      });
      deps.log?.(`tests ${label} exited ${result.exitCode}`);
    }
  }
  return evidence;
}

async function removeRunWorktrees(state: RunState, deps: OrchestratorDeps): Promise<void> {
  if (!state.origins?.length) return;
  for (let index = 0; index < state.origins.length; index += 1) {
    const origin = state.origins[index];
    const worktree = state.repos[index];
    if (!origin || !worktree) continue;
    if (await deps.git.isWorktree(worktree)) await deps.git.removeWorktree(origin, worktree);
  }
}

/** Diff and commit counts use the commit the worktree was branched from. */
function comparisonBase(state: RunState, repo: string): string {
  const origin = originOf(state, repo);
  return state.baseShas?.[origin] ?? state.baseShas?.[repo] ?? state.base;
}

function originOf(state: RunState, repo: string): string {
  const index = state.repos.indexOf(repo);
  return state.origins?.[index] ?? repo;
}

function worktreePath(runsDir: string, runId: string, index: number, origin: string): string {
  const base = path.basename(origin).replace(/[^A-Za-z0-9._-]+/g, "-") || "repo";
  return path.join(runsDir, runId, "worktrees", `${index}-${base}`);
}

function approved(state: RunState): RunResult {
  const prUrls = state.prUrls.map((entry) => entry.url);
  return {
    status: "approved",
    runId: state.runId,
    branch: state.branch,
    planPath: state.planPath,
    prUrl: prUrls[0],
    prUrls,
    review: state.lastReview,
  };
}
