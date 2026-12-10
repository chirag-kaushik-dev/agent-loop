import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { RunFailure } from "../src/errors.ts";
import { DIFF_BYTE_LIMIT } from "../src/git.ts";
import { parseIssueCheck } from "../src/issue-check.ts";
import { branchName, parseTask, resumeRun, slugify, startRun, type OrchestratorDeps } from "../src/orchestrator.ts";
import { saveRunState } from "../src/run-state.ts";
import type { RunLock } from "../src/lock.ts";
import type {
  AgentCreateOptions,
  AgentFactory,
  AgentHandle,
  AgentRole,
  GitClient,
  PrClient,
  RunOutcome,
} from "../src/types.ts";

const PLAN = "# Plan\n\n## Problem\n\nA bug.\n\n## Approach\n\nFix it.\n\n## Files to change\n\n- main.go\n\n## Test plan\n\nRun unit tests.\n\n## Review log\n\nNo review yet.\n";

test("approves on the first review and opens a pull request", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
  });
  const result = await startRun(taskInput(), harness.deps);
  assert.equal(result.status, "approved");
  assert.equal(result.prUrl, "https://example.com/pr/1");
  assert.equal(harness.git.commits.length, 1);
  assert.equal(harness.git.commits[0]?.message, "agent-loop: Fix the fare");
  assert.deepEqual(harness.git.commits[0]?.paths, ["main.go"]);
  assert.equal(harness.git.branch, "feat/fix-the-fare");
  assert.equal(harness.git.pushed, 1);
  assert.match(harness.pr.bodies[0] ?? "", /## Title/);
  assert.match(harness.pr.bodies[0] ?? "", /Fix the fare/);
  assert.match(harness.pr.bodies[0] ?? "", /## Review/);
  assert.match(harness.pr.bodies[0] ?? "", /approve/);
  assert.match(harness.pr.bodies[0] ?? "", /Ship it/);
  assert.equal((harness.pr.bodies[0] ?? "").includes("## Plan"), false);
  assert.deepEqual(harness.git.pulled, ["main"]);
  assert.deepEqual(harness.git.startPoints, ["origin/main"]);
  assert.equal(harness.sends.planner.length, 2);
  assert.equal(harness.sends.executor.length, 1);
  assert.equal(harness.sends.reviewer.length, 1);
});

test("stops when the pulled code no longer has the issue", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    planner: ['{"exists":false,"summary":"main.go already includes the infant fare."}'],
  });
  const result = await startRun(taskInput(), harness.deps);
  assert.equal(result.status, "issue_absent");
  assert.equal(harness.sends.planner.length, 1);
  assert.equal(harness.sends.executor.length, 0);
  assert.equal(harness.git.commits.length, 0);
  assert.equal(harness.git.removed.length, 1);
  assert.equal(harness.git.branches.size, 0);
  assert.match(harness.logs.join("\n"), /issue not present/);
});

test("sends plan and code feedback, then approves", async () => {
  const harness = createHarness({
    reviewer: [
      JSON.stringify({
        verdict: "changes_requested",
        summary: "Test plan is thin",
        planChanges: [{ section: "Test plan", change: "name the package" }],
        codeChanges: [{ path: "main.go", change: "cover the nil case" }],
      }),
      '{"verdict":"approve","summary":"Good now","planChanges":[],"codeChanges":[]}',
    ],
  });
  const result = await startRun(taskInput(3), harness.deps);
  assert.equal(result.status, "approved");
  assert.equal(harness.sends.planner.length, 3);
  assert.equal(harness.sends.executor.length, 2);
  assert.match(harness.sends.planner[2] ?? "", /name the package/);
  assert.match(harness.sends.executor[1] ?? "", /cover the nil case/);
});

test("stops unpushed when every review requests changes", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"changes_requested","summary":"still wrong","planChanges":[{"section":"Approach","change":"narrow the fix"}],"codeChanges":[]}'],
  });
  const result = await startRun(taskInput(2), harness.deps);
  assert.equal(result.status, "exhausted");
  assert.equal(result.prUrl, undefined);
  assert.equal(harness.git.pushed, 0);
  assert.equal(harness.git.commits.length, 0);
  assert.equal(harness.sends.planner.length, 3);
  assert.equal(harness.sends.executor.length, 1);
});

test("retries invalid reviewer JSON once", async () => {
  const harness = createHarness({
    reviewer: ["not json", '{"verdict":"approve","summary":"ok","planChanges":[],"codeChanges":[]}'],
  });
  const result = await startRun(taskInput(), harness.deps);
  assert.equal(result.status, "approved");
  assert.equal(harness.sends.reviewer.length, 2);
  assert.match(harness.sends.reviewer[1] ?? "", /not valid review JSON/);
});

test("fails when reviewer JSON stays invalid", async () => {
  const harness = createHarness({ reviewer: ["nope", "still nope"] });
  await assert.rejects(() => startRun(taskInput(), harness.deps), RunFailure);
  assert.equal(harness.git.pushed, 0);
});

test("refuses to stage secret paths", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"ok","planChanges":[],"codeChanges":[]}'],
    changed: [".env", "main.go"],
  });
  await startRun(taskInput(), harness.deps);
  assert.deepEqual(harness.git.commits[0]?.paths, ["main.go"]);
  assert.match(harness.logs.join("\n"), /refusing to stage secret paths in \/repo: \.env/);
});

test("mixed-resets a commit the executor creates", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"ok","planChanges":[],"codeChanges":[]}'],
    moveHeadOn: "executor",
  });
  await startRun(taskInput(), harness.deps);
  assert.deepEqual(harness.git.resets, ["aaa"]);
  assert.equal(harness.git.headSha, "aaa");
});

test("resume continues from the last review", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"ok","planChanges":[],"codeChanges":[]}'],
  });
  const planPath = "plans/2026-12-08-fix-the-fare.md";
  harness.git.branch = "agent/fix-the-fare";
  await mkdir(harness.deps.plansDir, { recursive: true });
  await writeFile(path.join(harness.deps.plansDir, "2026-12-08-fix-the-fare.md"), PLAN);
  await saveRunState(harness.deps.runsDir, {
    runId: "run-resume",
    repo: "/repo",
    repos: ["/repo"],
    pushedRepos: [],
    prUrls: [],
    base: "main",
    branch: "agent/fix-the-fare",
    planPath,
    taskTitle: "Fix the fare",
    taskBody: "The fare total drops the infant.",
    round: 1,
    maxRounds: 2,
    models: { planner: "composer-2.5", executor: "composer-2.5", reviewer: "composer-2.5" },
    plannerAgentId: "planner-saved",
    executorAgentId: "executor-saved",
    reviewerAgentId: "reviewer-saved",
    lastReview: {
      verdict: "changes_requested",
      summary: "rename",
      planChanges: [],
      codeChanges: [{ path: "main.go", change: "rename the helper" }],
    },
    status: "running",
    pushed: false,
  });

  const resumed = await resumeRun("run-resume", harness.deps);
  assert.equal(resumed.status, "approved");
  assert.equal(harness.git.checkedOut, "agent/fix-the-fare");
  assert.deepEqual(harness.sends.planner, []);
  assert.equal(harness.sends.executor.length, 1);
  assert.match(harness.sends.executor[0] ?? "", /rename the helper/);
});

test("leaves a declined repository unpushed and still pushes the ones accepted", async () => {
  const asked: string[] = [];
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    confirmPush: async (input) => {
      asked.push(input.repo);
      return input.repo.endsWith("udaan");
    },
  });
  const result = await startRun(taskInput(3, ["/udaan", "/milaap"]), harness.deps);
  assert.deepEqual(asked, ["/udaan", "/milaap"]);
  assert.equal(result.status, "unpushed");
  assert.deepEqual(result.prUrls, ["https://example.com/pr/1"]);
  assert.equal(harness.pr.repos.length, 1);
  assert.match(harness.pr.repos[0] ?? "", /0-udaan$/);
  assert.equal(harness.git.pushed, 1);
  assert.match(harness.logs.join("\n"), /push declined for \/milaap/);
});

test("opens one pull request per repository", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
  });
  const result = await startRun(taskInput(3, ["/udaan", "/milaap"]), harness.deps);
  assert.equal(result.status, "approved");
  assert.deepEqual(result.prUrls, ["https://example.com/pr/1", "https://example.com/pr/2"]);
  assert.match(harness.pr.repos[0] ?? "", /0-udaan$/);
  assert.match(harness.pr.repos[1] ?? "", /1-milaap$/);
  assert.equal(harness.git.commits.length, 2);
  assert.match(harness.sends.planner[0] ?? "", /0-udaan/);
  assert.match(harness.sends.planner[0] ?? "", /1-milaap/);
  assert.equal(harness.git.checkedOut, "");
  assert.deepEqual(harness.git.pulled, ["main", "main"]);
  assert.deepEqual(harness.git.startPoints, ["origin/main", "origin/main"]);
});

test("keeps the executor idle until the plan is approved", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    confirmPlan: async () => false,
  });
  const result = await startRun(taskInput(), harness.deps);
  assert.equal(result.status, "plan_declined");
  assert.equal(harness.sends.planner.length, 2);
  assert.equal(harness.sends.executor.length, 0);
  assert.equal(harness.git.pushed, 0);
  assert.equal(harness.git.removed.length, 0);
  assert.match(harness.logs.join("\n"), /plan declined/);
});

test("skips plan confirmation when it is turned off", async () => {
  let asked = false;
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    confirmPlanEnabled: false,
    confirmPlan: async () => {
      asked = true;
      return false;
    },
  });
  const result = await startRun(taskInput(), harness.deps);
  assert.equal(result.status, "approved");
  assert.equal(asked, false);
  assert.equal(harness.sends.executor.length, 1);
});

test("does not approve when tests fail", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    testCommand: ["go", "test", "./..."],
    execResult: { exitCode: 1, output: "FAIL main" },
  });
  const result = await startRun(taskInput(1), harness.deps);
  assert.equal(result.status, "exhausted");
  assert.equal(harness.git.pushed, 0);
  assert.equal(harness.git.commits.length, 0);
  assert.match(harness.logs.join("\n"), /tests \/repo exited 1/);
});

test("tests the changed package and skips a checkout with no code change", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    changed: ["main.go"],
    fileContents: { "go.mod": "module example\n" },
  });
  const result = await startRun(taskInput(), harness.deps);
  assert.equal(result.status, "approved");
  assert.deepEqual(harness.git.executed, [["go", "test", "."]]);

  const untouched = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    changed: [],
    ahead: 1,
    fileContents: { "go.mod": "module example\n" },
    testCommand: ["go", "test", "./..."],
  });
  const skipped = await startRun(taskInput(), untouched.deps);
  assert.equal(skipped.status, "approved");
  assert.deepEqual(untouched.git.executed, []);
  assert.match(untouched.logs.join("\n"), /skipped, no code changes/);
});

test("puts the test command and output in the pull request", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    testCommand: ["go", "test", "./..."],
    execResult: { exitCode: 0, output: "ok  \tpkg" },
  });
  const result = await startRun(taskInput(), harness.deps);
  assert.equal(result.status, "approved");
  assert.equal(harness.pr.drafts[0], true);
  assert.match(harness.pr.bodies[0] ?? "", /## Tests performed/);
  assert.match(harness.pr.bodies[0] ?? "", /`go test \.\/\.\.\.` exited 0/);
  assert.match(harness.pr.bodies[0] ?? "", /ok\s+pkg/);
  assert.equal(result.prUrl, "https://example.com/pr/1");
});

test("refuses a file whose contents contain a token", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    fileContents: { "main.go": 'const key = "AKIAIOSFODNN7EXAMPLE"\n' },
  });
  const result = await startRun(taskInput(1), harness.deps);
  assert.equal(result.status, "exhausted");
  assert.equal(harness.git.commits.length, 0);
  assert.match(result.review?.summary ?? "", /main.go \(aws-access-key\)/);
  assert.equal((result.review?.summary ?? "").includes("AKIAIOSFODNN7EXAMPLE"), false);
});

test("reviews a large diff in parts and approves only when every part approves", async () => {
  const diff =
    "diff --git a/docs/agent-loop/2026-12-08-fix-the-fare.md b/docs/agent-loop/2026-12-08-fix-the-fare.md\n+plan\n" +
    `diff --git a/main.go b/main.go\n+${"x".repeat(DIFF_BYTE_LIMIT)}\n`;
  const approved = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    diff,
  });
  const result = await startRun(taskInput(1), approved.deps);
  assert.equal(result.status, "approved");
  assert.ok(approved.sends.reviewer.length >= 2);
  assert.match(approved.sends.reviewer[0] ?? "", /part 1 of /);
  assert.equal((approved.sends.reviewer[0] ?? "").includes("Previously reviewed"), false);
  const lastPart = approved.sends.reviewer.at(-1) ?? "";
  assert.match(lastPart, /main\.go/);
  assert.match(lastPart, /Previously reviewed parts/);
  assert.match(lastPart, /Ship it/);

  const blocked = createHarness({
    reviewer: [
      '{"verdict":"approve","summary":"plan file ok","planChanges":[],"codeChanges":[]}',
      '{"verdict":"changes_requested","summary":"nil check","planChanges":[],"codeChanges":[{"path":"main.go","change":"handle nil"}]}',
    ],
    diff,
  });
  const denied = await startRun(taskInput(1), blocked.deps);
  assert.equal(denied.status, "exhausted");
  assert.equal(blocked.git.commits.length, 0);
  assert.match(denied.review?.summary ?? "", /nil check/);
});

test("holds approval until an extra file is named in the plan", async () => {
  const harness = createHarness({
    reviewer: ['{"verdict":"approve","summary":"Ship it","planChanges":[],"codeChanges":[]}'],
    changed: ["main.go", "other.go"],
  });
  const result = await startRun(taskInput(1), harness.deps);
  assert.equal(result.status, "exhausted");
  assert.equal(harness.git.commits.length, 0);
  assert.match(result.review?.summary ?? "", /other.go/);
});

test("slug and task heading", () => {
  assert.equal(slugify("Fix the fare!"), "fix-the-fare");
  assert.deepEqual(parseTask("# Fix the fare\n\nThe infant total is wrong.\n"), {
    title: "Fix the fare",
    body: "The infant total is wrong.",
  });
  assert.equal(branchName("Fix the fare", "## Type\n\nbug\n\n`bug` or `task`."), "fix/fix-the-fare");
  assert.equal(branchName("Add a column", "## Type\n\ntask\n"), "feat/add-a-column");
  assert.equal(branchName("Add a column", "No type section."), "feat/add-a-column");
  const present = parseIssueCheck('{"exists":true,"summary":"still broken"}');
  assert.equal(present.ok && present.check.exists, true);
  const gone = parseIssueCheck("```json\n{\"exists\":false,\"summary\":\"already fixed\"}\n```");
  assert.equal(gone.ok && gone.check.exists, false);
  assert.equal(parseIssueCheck("not json").ok, false);
});

function taskInput(maxRounds = 3, repos = ["/repo"]) {
  return {
    repos,
    taskTitle: "Fix the fare",
    taskBody: "The fare total drops the infant.",
    base: "main",
    maxRounds,
    models: { planner: "composer-2.5", executor: "composer-2.5", reviewer: "composer-2.5" },
  };
}

function createHarness(options: {
  reviewer: string[];
  planner?: string[];
  changed?: string[];
  moveHeadOn?: AgentRole;
  confirmPush?: (input: { repo: string; branch: string; files: string[] }) => Promise<boolean>;
  confirmPlan?: (input: { planPath: string; file: string }) => Promise<boolean>;
  confirmPlanEnabled?: boolean;
  testCommand?: string[];
  ahead?: number;
  execResult?: { exitCode: number; output: string };
  fileContents?: Record<string, string>;
  diff?: string;
}): {
  deps: OrchestratorDeps;
  git: FakeGit;
  pr: FakePr;
  sends: Record<AgentRole, string[]>;
  replies: Record<AgentRole, string[]>;
  logs: string[];
  factory: AgentFactory;
} {
  const sends: Record<AgentRole, string[]> = { planner: [], executor: [], reviewer: [] };
  const replies: Record<AgentRole, string[]> = {
    planner: options.planner ?? [
      '{"exists":true,"summary":"The fare total still drops the infant."}',
      "planned",
    ],
    executor: ["implemented"],
    reviewer: [...options.reviewer],
  };
  const runsDir = mkdtempSync(path.join(tmpdir(), "agent-loop-runs-"));
  const plansDir = path.join(runsDir, "plans");
  const git = new FakeGit(options.changed ?? ["main.go"]);
  git.ahead = options.ahead ?? 0;
  if (options.execResult) git.execResult = options.execResult;
  if (options.diff) git.diff = options.diff;
  for (const [file, text] of Object.entries(options.fileContents ?? {})) git.files.set(file, text);
  const pr = new FakePr();
  const logs: string[] = [];
  const factory = scriptedFactory(sends, replies, git, plansDir, options.moveHeadOn);

  return {
    deps: {
      agents: factory,
      git,
      pr,
      lock: new MemoryLock(),
      runsDir,
      plansDir,
      log: (message) => logs.push(message),
      now: () => new Date("2026-12-08T00:00:00.000Z"),
      confirmPush: options.confirmPush ?? (async () => true),
      confirmPlanEnabled: options.confirmPlanEnabled ?? true,
      confirmPlan: options.confirmPlan ?? (async () => true),
      testCommand: options.testCommand,
    },
    git,
    pr,
    sends,
    replies,
    logs,
    factory,
  };
}

function scriptedFactory(
  sends: Record<AgentRole, string[]>,
  replies: Record<AgentRole, string[]>,
  git: FakeGit,
  plansDir: string,
  moveHeadOn?: AgentRole,
): AgentFactory {
  let sequence = 0;
  const make = (role: AgentRole, agentId: string): AgentHandle => ({
    agentId,
    async send(prompt: string): Promise<RunOutcome> {
      sends[role].push(prompt);
      if (role === "planner") {
        await mkdir(plansDir, { recursive: true });
        await writeFile(path.join(plansDir, "2026-12-08-fix-the-fare.md"), PLAN);
      }
      if (role === moveHeadOn) git.headSha = "bbb";
      const queue = replies[role];
      const result = queue.length > 1 ? queue.shift()! : queue[0] ?? "";
      return { id: `${role}-run`, status: "finished", result };
    },
    async dispose() {},
  });

  return {
    async create(role: AgentRole, _options: AgentCreateOptions) {
      sequence += 1;
      return make(role, `${role}-${sequence}`);
    },
    async resume(role: AgentRole, agentId: string) {
      return make(role, agentId);
    },
  };
}

class MemoryLock implements RunLock {
  held: string[] = [];
  async acquire(repo: string): Promise<void> {
    this.held.push(repo);
  }
  async release(repo: string): Promise<void> {
    this.held = this.held.filter((item) => item !== repo);
  }
}

class FakeGit implements GitClient {
  headSha = "aaa";
  resets: string[] = [];
  commits: Array<{ message: string; paths: string[] }> = [];
  pushed = 0;
  branch = "";
  branches = new Map<string, string>();
  checkedOut = "";
  files = new Map<string, string>();
  planPath = "plans/2026-12-08-fix-the-fare.md";
  worktrees: Array<{ origin: string; worktree: string; branch: string }> = [];
  removed: string[] = [];
  pulled: string[] = [];
  startPoints: string[] = [];
  ahead = 0;
  execResult = { exitCode: 0, output: "ok" };
  executed: string[][] = [];
  diff = "diff --git a/main.go b/main.go\n+fix\n";

  constructor(private readonly changed: string[]) {}

  async assertClean(): Promise<void> {}
  async defaultBranch(): Promise<string> {
    return "main";
  }
  async branchExists(repo: string, branch: string): Promise<boolean> {
    if (this.branches.has(repo)) return this.branches.get(repo) === branch;
    if (this.branches.size > 0) return false;
    return this.branch === branch;
  }
  async createBranch(repo: string, branch: string): Promise<void> {
    this.branches.set(repo, branch);
    this.branch = branch;
  }
  async commonDir(repo: string): Promise<string> {
    return `${repo}/.git`;
  }
  async pullBase(_repo: string, branch: string): Promise<string> {
    const name = branch.replace(/^origin\//, "");
    this.pulled.push(name);
    return `origin/${name}`;
  }
  async revParse(): Promise<string> {
    return "abc123";
  }
  async addWorktree(origin: string, worktree: string, branch: string, startPoint: string): Promise<void> {
    this.branches.set(origin, branch);
    this.branch = branch;
    this.startPoints.push(startPoint);
    this.worktrees.push({ origin, worktree, branch });
  }
  async attachWorktree(origin: string, worktree: string, branch: string): Promise<void> {
    this.worktrees.push({ origin, worktree, branch });
  }
  async removeWorktree(_origin: string, worktree: string): Promise<void> {
    this.removed.push(worktree);
    this.worktrees = this.worktrees.filter((item) => item.worktree !== worktree);
  }
  async isWorktree(dir: string): Promise<boolean> {
    return this.worktrees.some((item) => item.worktree === dir);
  }
  async exec(_repo: string, args: string[]): Promise<{ exitCode: number; output: string }> {
    this.executed.push(args);
    return this.execResult;
  }
  async checkout(_repo: string, branch: string): Promise<void> {
    this.checkedOut = branch;
  }
  async deleteBranch(repo: string, branch: string): Promise<void> {
    if (this.branches.get(repo) === branch) this.branches.delete(repo);
  }
  async head(): Promise<string> {
    return this.headSha;
  }
  async resetMixed(_repo: string, sha: string): Promise<void> {
    this.resets.push(sha);
    this.headSha = sha;
  }
  async commitsAhead(): Promise<number> {
    return this.ahead || this.commits.length;
  }
  async collectDiff(): Promise<string> {
    return this.diff;
  }
  async changedPaths(): Promise<string[]> {
    return [...this.changed];
  }
  async commit(_repo: string, message: string, paths: string[]): Promise<void> {
    this.commits.push({ message, paths });
  }
  async push(): Promise<void> {
    this.pushed += 1;
  }
  async readFile(_repo: string, relPath: string): Promise<string> {
    const text = this.files.get(relPath);
    if (text === undefined) throw new Error(`missing ${relPath}`);
    return text;
  }
  async fileExists(_repo: string, relPath: string): Promise<boolean> {
    return this.files.has(relPath);
  }
}

class FakePr implements PrClient {
  bodies: string[] = [];
  repos: string[] = [];
  drafts: boolean[] = [];
  async assertAuth(): Promise<void> {}
  async create(input: { repo: string; body: string; draft: boolean }): Promise<string> {
    this.bodies.push(input.body);
    this.repos.push(input.repo);
    this.drafts.push(input.draft);
    return `https://example.com/pr/${this.repos.length}`;
  }
}
