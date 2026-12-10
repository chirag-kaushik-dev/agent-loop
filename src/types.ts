export type Verdict = "approve" | "changes_requested";

export interface PlanChange {
  section: string;
  change: string;
}

export interface CodeChange {
  path: string;
  change: string;
}

export interface Review {
  verdict: Verdict;
  summary: string;
  planChanges: PlanChange[];
  codeChanges: CodeChange[];
}

export interface Models {
  planner: string;
  executor: string;
  reviewer: string;
}

export type RunStatus = "running" | "approved" | "exhausted" | "issue_absent";

/** One orchestrator test run, kept for the pull request body. */
export interface TestEvidence {
  repo: string;
  command: string;
  exitCode: number;
  /** Tail of combined stdout and stderr. */
  output: string;
}

export interface PullRequestRef {
  repo: string;
  url: string;
}

export interface RunState {
  runId: string;
  /** First selected repository. Kept so older run state still loads. */
  repo: string;
  /** Every repository in this run. `--repo` leaves this as a single path. */
  repos: string[];
  /**
   * Checkouts the user selected. When set, `repos` are the isolated worktrees.
   * Older runs omit this and edit `repos` in place.
   */
  origins?: string[];
  /** Round whose plan file is already written. Resume skips the planner for it. */
  stagedRound?: number;
  /** Round whose plan the operator already accepted. */
  planConfirmedRound?: number;
  /** The planner already checked the pulled code for this issue. */
  issueChecked?: boolean;
  /** Latest orchestrator test runs, one entry per repository. */
  testEvidence?: TestEvidence[];
  base: string;
  /** Commit each checkout was branched from, keyed by the original repo path. */
  baseShas?: Record<string, string>;
  branch: string;
  planPath: string;
  taskTitle: string;
  taskBody: string;
  /** Last completed review round. Zero means planning has not finished a review yet. */
  round: number;
  maxRounds: number;
  models: Models;
  plannerAgentId?: string;
  executorAgentId?: string;
  reviewerAgentId?: string;
  lastReview?: Review;
  status: RunStatus;
  /** True after every repository that changed has been pushed. */
  pushed: boolean;
  /** Repositories whose approval commit is already on the remote. */
  pushedRepos: string[];
  prUrl?: string;
  prUrls: PullRequestRef[];
}

export interface RunOutcome {
  id: string;
  status: "finished";
  result: string;
}

export interface AgentHandle {
  agentId: string;
  send(prompt: string): Promise<RunOutcome>;
  dispose(): Promise<void>;
}

export type AgentRole = "planner" | "executor" | "reviewer";

export interface AgentCreateOptions {
  repos: string[];
  model: string;
}

export interface AgentFactory {
  create(role: AgentRole, options: AgentCreateOptions): Promise<AgentHandle>;
  resume(role: AgentRole, agentId: string, options: AgentCreateOptions): Promise<AgentHandle>;
}

export interface GitClient {
  assertClean(repo: string): Promise<void>;
  defaultBranch(repo: string): Promise<string>;
  branchExists(repo: string, branch: string): Promise<boolean>;
  /**
   * Fetch `branch` from origin and fast-forward it when that is safe.
   * Returns the remote ref the new worktree should start from.
   */
  pullBase(repo: string, branch: string): Promise<string>;
  revParse(repo: string, ref: string): Promise<string>;
  createBranch(repo: string, branch: string, base: string): Promise<void>;
  /** Absolute git common dir, shared by every worktree of this checkout. */
  commonDir(repo: string): Promise<string>;
  /** Create `branch` from `startPoint` and check it out in a new worktree. */
  addWorktree(origin: string, worktree: string, branch: string, startPoint: string): Promise<void>;
  /** Check out an existing branch in a new worktree. */
  attachWorktree(origin: string, worktree: string, branch: string): Promise<void>;
  removeWorktree(origin: string, worktree: string): Promise<void>;
  isWorktree(dir: string): Promise<boolean>;
  /** Run a command in the checkout. A non-zero exit is returned, not thrown. */
  exec(repo: string, args: string[]): Promise<{ exitCode: number; output: string }>;
  checkout(repo: string, branch: string): Promise<void>;
  deleteBranch(repo: string, branch: string): Promise<void>;
  head(repo: string): Promise<string>;
  resetMixed(repo: string, sha: string): Promise<void>;
  commitsAhead(repo: string, base: string): Promise<number>;
  collectDiff(repo: string, base: string): Promise<string>;
  changedPaths(repo: string, base: string): Promise<string[]>;
  commit(repo: string, message: string, paths: string[]): Promise<void>;
  push(repo: string): Promise<void>;
  readFile(repo: string, relPath: string): Promise<string>;
  fileExists(repo: string, relPath: string): Promise<boolean>;
}

export interface PrCreateInput {
  repo: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface PrClient {
  assertAuth(): Promise<void>;
  create(input: PrCreateInput): Promise<string>;
}

export interface RunResult {
  status: "approved" | "exhausted" | "unpushed" | "plan_declined" | "issue_absent";
  runId: string;
  branch: string;
  planPath: string;
  prUrl?: string;
  prUrls?: string[];
  review?: Review;
}
