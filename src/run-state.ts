import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { StartupError } from "./errors.js";
import type { RunState } from "./types.js";

export async function saveRunState(runsDir: string, state: RunState): Promise<void> {
  const dir = path.join(runsDir, state.runId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "state.json"), JSON.stringify(state, null, 2), "utf8");
}

export async function loadRunState(runsDir: string, runId: string): Promise<RunState> {
  const file = path.join(runsDir, runId, "state.json");
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new StartupError(`run state not found: ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StartupError(`run state is not valid JSON: ${file}`);
  }
  if (!isRunState(parsed)) {
    throw new StartupError(`run state is missing required fields: ${file}`);
  }
  return normalizeRunState(parsed);
}

function normalizeRunState(state: RunState): RunState {
  const repos = state.repos?.length ? state.repos : state.repo ? [state.repo] : [];
  if (repos.length === 0) throw new StartupError("run state has no repositories");
  return {
    ...state,
    repo: repos[0] ?? state.repo,
    repos,
    pushedRepos: state.pushedRepos ?? [],
    prUrls: state.prUrls?.length
      ? state.prUrls
      : state.prUrl
        ? [{ repo: repos[0] ?? state.repo, url: state.prUrl }]
        : [],
  };
}

function isRunState(value: unknown): value is RunState {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.runId === "string" &&
    typeof record.repo === "string" &&
    (record.repos === undefined || (Array.isArray(record.repos) && record.repos.every((repo) => typeof repo === "string"))) &&
    typeof record.base === "string" &&
    typeof record.branch === "string" &&
    typeof record.planPath === "string" &&
    typeof record.taskTitle === "string" &&
    typeof record.round === "number" &&
    typeof record.maxRounds === "number"
  );
}
