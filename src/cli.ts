import { readFile } from "node:fs/promises";
import path from "node:path";
import { stderr, stdin } from "node:process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createSdkAgentFactory } from "./agents.js";
import { StartupError, RunFailure } from "./errors.js";
import { confirmPlanEnabled, loadDotEnv, parseTestCommand, pickFlag, resolveRepoSet } from "./env.js";
import { ExecGit } from "./git.js";
import { GitDirLock } from "./lock.js";
import { parseTask, resumeRun, startRun } from "./orchestrator.js";
import { GhPr } from "./pr.js";
import { Monitor } from "./monitor.js";
import { acceptedPushAnswer } from "./confirm.js";
import { openInEditor } from "./open-editor.js";

const DEFAULT_MODEL = "composer-2.5";
const DEFAULT_MAX_ROUNDS = "3";

async function main(): Promise<void> {
  let monitor: Monitor | undefined;
  try {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    await loadDotEnv(path.join(packageRoot, ".env"));
    monitor = Monitor.forStream(process.stderr);

    const [command, ...rest] = process.argv.slice(2);
    if (command === "run") {
      await runCommand(rest, packageRoot, monitor);
      return;
    }
    if (command === "resume") {
      await resumeCommand(rest, packageRoot, monitor);
      return;
    }
    monitor.block("loop", "help", usage());
    process.exitCode = 1;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const active = monitor ?? Monitor.forStream(process.stderr);
    active.fail(message);
    active.close();
    if (err instanceof StartupError) process.exitCode = 1;
    else if (err instanceof RunFailure) process.exitCode = 2;
    else process.exitCode = 1;
  } finally {
    monitor?.close();
  }
}

async function runCommand(argv: string[], packageRoot: string, monitor: Monitor): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string" },
      task: { type: "string" },
      base: { type: "string" },
      "max-rounds": { type: "string" },
      model: { type: "string" },
      "planner-model": { type: "string" },
      "executor-model": { type: "string" },
      "reviewer-model": { type: "string" },
      "confirm-plan": { type: "boolean" },
      "no-confirm-plan": { type: "boolean" },
      "test-cmd": { type: "string" },
      "no-color": { type: "boolean" },
    },
    strict: true,
  });
  if (values["no-color"]) monitor.setColor(false);

  const repos = resolveRepoSet(values.repo, process.env.AGENT_LOOP_REPO, process.env.AGENT_LOOP_REPOS);
  const taskFile = pickFlag(values.task, process.env.AGENT_LOOP_TASK);
  if (!taskFile) {
    throw new StartupError("run requires --task, or AGENT_LOOP_TASK");
  }

  const apiKey = requireApiKey();
  const taskMarkdown = await readFile(path.resolve(taskFile), "utf8").catch(() => {
    throw new StartupError(`task file not found: ${taskFile}`);
  });
  const task = parseTask(taskMarkdown);
  const model = pickFlag(values.model, process.env.AGENT_LOOP_MODEL, DEFAULT_MODEL) ?? DEFAULT_MODEL;
  const maxRounds = Number(pickFlag(values["max-rounds"], process.env.AGENT_LOOP_MAX_ROUNDS, DEFAULT_MAX_ROUNDS));
  const base = pickFlag(values.base, process.env.AGENT_LOOP_BASE);

  const result = await startRun(
    {
      repos,
      taskTitle: task.title,
      taskBody: task.body,
      base,
      maxRounds,
      models: {
        planner: pickFlag(values["planner-model"], process.env.AGENT_LOOP_PLANNER_MODEL) ?? model,
        executor: pickFlag(values["executor-model"], process.env.AGENT_LOOP_EXECUTOR_MODEL) ?? model,
        reviewer: pickFlag(values["reviewer-model"], process.env.AGENT_LOOP_REVIEWER_MODEL) ?? model,
      },
    },
    deps(packageRoot, apiKey, monitor, {
      confirmPlan: confirmPlanEnabled(values["confirm-plan"], values["no-confirm-plan"], process.env.AGENT_LOOP_CONFIRM_PLAN),
      testCommand: parseTestCommand(values["test-cmd"], process.env.AGENT_LOOP_TEST_CMD),
    }),
  );
  finish(monitor, result.status, result.prUrls ?? (result.prUrl ? [result.prUrl] : []));
}

async function resumeCommand(argv: string[], packageRoot: string, monitor: Monitor): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      run: { type: "string" },
      "confirm-plan": { type: "boolean" },
      "no-confirm-plan": { type: "boolean" },
      "test-cmd": { type: "string" },
      "no-color": { type: "boolean" },
    },
    strict: true,
  });
  if (values["no-color"]) monitor.setColor(false);
  const runId = pickFlag(values.run, process.env.AGENT_LOOP_RUN);
  if (!runId) throw new StartupError("resume requires --run, or AGENT_LOOP_RUN");
  const apiKey = requireApiKey();
  const result = await resumeRun(
    runId,
    deps(packageRoot, apiKey, monitor, {
      confirmPlan: confirmPlanEnabled(values["confirm-plan"], values["no-confirm-plan"], process.env.AGENT_LOOP_CONFIRM_PLAN),
      testCommand: parseTestCommand(values["test-cmd"], process.env.AGENT_LOOP_TEST_CMD),
    }),
  );
  finish(monitor, result.status, result.prUrls ?? (result.prUrl ? [result.prUrl] : []));
}

function deps(
  packageRoot: string,
  apiKey: string,
  monitor: Monitor,
  options: { confirmPlan: boolean; testCommand?: string[] },
) {
  const git = new ExecGit();
  return {
    agents: createSdkAgentFactory(apiKey, monitor),
    git,
    pr: new GhPr(),
    lock: new GitDirLock(git),
    runsDir: path.join(packageRoot, "runs"),
    plansDir: path.join(packageRoot, "plans"),
    log: (message: string) => monitor.loop(message),
    confirmPush: confirmPushOnTerminal,
    confirmPlanEnabled: options.confirmPlan,
    confirmPlan: confirmPlanOnTerminal,
    testCommand: options.testCommand,
  };
}

async function confirmPlanOnTerminal(input: { planPath: string; file: string }): Promise<boolean> {
  if (!stdin.isTTY) {
    throw new RunFailure("refusing to start the executor without a terminal confirmation of the plan");
  }
  await openInEditor(input.file);
  const rl = createInterface({ input: stdin, output: stderr });
  try {
    const answer = await rl.question(`\nOpened ${input.file}\nApprove ${input.planPath} and start the executor? [y/N] `);
    return acceptedPushAnswer(answer);
  } finally {
    rl.close();
  }
}

async function confirmPushOnTerminal(input: { repo: string; branch: string; files: string[] }): Promise<boolean> {
  if (!stdin.isTTY) {
    throw new RunFailure("refusing to push without a terminal confirmation");
  }
  const files = input.files.length > 0 ? input.files.join(", ") : "existing commits";
  const rl = createInterface({ input: stdin, output: stderr });
  try {
    const answer = await rl.question(`\nPush ${input.repo} (${input.branch}: ${files}) and open a pull request? [y/N] `);
    return acceptedPushAnswer(answer);
  } finally {
    rl.close();
  }
}

function requireApiKey(): string {
  const apiKey = process.env.CURSOR_API_KEY?.trim();
  if (!apiKey) throw new StartupError("CURSOR_API_KEY is not set");
  return apiKey;
}

function finish(
  monitor: Monitor,
  status: "approved" | "exhausted" | "unpushed" | "plan_declined" | "issue_absent",
  prUrls: string[],
): void {
  if (status === "exhausted") {
    monitor.loop("review did not approve within max rounds; branch was left unpushed");
    process.exitCode = 2;
    return;
  }
  if (status === "plan_declined") {
    monitor.loop("plan declined; executor was not started");
    process.exitCode = 2;
    return;
  }
  if (status === "issue_absent") {
    monitor.loop("issue is not in the pulled code; run stopped");
    process.exitCode = 2;
    return;
  }
  if (status === "unpushed") {
    monitor.loop("push declined; remaining branches were left local");
    process.exitCode = prUrls.length > 0 ? 0 : 2;
  }
  for (const url of prUrls) process.stdout.write(`${url}\n`);
}

function usage(): string {
  return [
    "Usage:",
    "  agent-loop run [--repo <one-path>] [--task <file.md>] [--base <branch>] [--max-rounds 3]",
    "                [--model composer-2.5] [--planner-model <id>] [--executor-model <id>] [--reviewer-model <id>]",
    "                [--test-cmd <command>] [--confirm-plan | --no-confirm-plan] [--no-color]",
    "  agent-loop resume [--run <run-id>] [--test-cmd <command>] [--confirm-plan | --no-confirm-plan] [--no-color]",
    "",
    "A flag overrides the matching environment variable. The shell overrides .env.",
    "--repo and AGENT_LOOP_REPO select one repository. AGENT_LOOP_REPOS is the comma-separated set.",
    "The run edits a git worktree, not the checkout you have open.",
    "Plan confirmation is on unless AGENT_LOOP_CONFIRM_PLAN is false or --no-confirm-plan is set.",
    "See .env.example for AGENT_LOOP_REPO, AGENT_LOOP_REPOS, AGENT_LOOP_TASK, AGENT_LOOP_BASE, AGENT_LOOP_MAX_ROUNDS,",
    "AGENT_LOOP_MODEL, AGENT_LOOP_PLANNER_MODEL, AGENT_LOOP_EXECUTOR_MODEL, AGENT_LOOP_REVIEWER_MODEL,",
    "AGENT_LOOP_CONFIRM_PLAN, AGENT_LOOP_TEST_CMD, AGENT_LOOP_EDITOR, AGENT_LOOP_RUN, CURSOR_API_KEY, NO_COLOR, and FORCE_COLOR.",
    "",
    "Exit codes: 0 approved pull request, 1 startup failure, 2 run or review failure, or max rounds exhausted.",
  ].join("\n");
}

void main();
