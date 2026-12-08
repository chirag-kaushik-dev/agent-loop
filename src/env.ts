import { readFile } from "node:fs/promises";
import { StartupError } from "./errors.js";

/** Load KEY=VALUE lines from a dotenv file without overriding existing variables. */
export async function loadDotEnv(file: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/**
 * A command flag wins. Otherwise the environment value is used, then the fallback.
 * An empty flag does not fall through to the environment.
 */
export function pickFlag(flag: string | undefined, envValue: string | undefined, fallback?: string): string | undefined {
  if (flag !== undefined) {
    const trimmed = flag.trim();
    return trimmed || fallback;
  }
  const fromEnv = envValue?.trim();
  if (fromEnv) return fromEnv;
  return fallback;
}

/** Comma- or newline-separated repository paths. */
export function splitRepoList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[\n,]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * `--repo` and `AGENT_LOOP_REPO` select exactly one repository.
 * Otherwise every path in `AGENT_LOOP_REPOS` is in scope.
 */
export function resolveRepoSet(
  flagRepo: string | undefined,
  envRepo: string | undefined,
  envRepos: string | undefined,
): string[] {
  if (flagRepo !== undefined) return [oneRepo(flagRepo, "--repo")];
  if (envRepo?.trim()) return [oneRepo(envRepo, "AGENT_LOOP_REPO")];
  const many = splitRepoList(envRepos);
  if (many.length === 0) {
    throw new StartupError("run requires --repo, AGENT_LOOP_REPO, or AGENT_LOOP_REPOS");
  }
  return many;
}

/**
 * Plan confirmation is on unless the operator turns it off.
 * `--no-confirm-plan` wins over `--confirm-plan`. Both win over the environment.
 */
export function confirmPlanEnabled(
  confirmFlag: boolean | undefined,
  skipFlag: boolean | undefined,
  envValue: string | undefined,
): boolean {
  if (skipFlag) return false;
  if (confirmFlag) return true;
  if (envValue === undefined || envValue.trim() === "") return true;
  const value = envValue.trim().toLowerCase();
  if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
  if (value === "0" || value === "false" || value === "no" || value === "off") return false;
  throw new StartupError("AGENT_LOOP_CONFIRM_PLAN must be true or false");
}

/** Shell-style split of a test command. Empty means discover one per repository. */
export function parseTestCommand(flag: string | undefined, envValue: string | undefined): string[] | undefined {
  const raw = pickFlag(flag, envValue);
  if (!raw) return undefined;
  const parts = raw.split(/\s+/).filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function oneRepo(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new StartupError(`${label} requires one repository path`);
  if (splitRepoList(trimmed).length !== 1) {
    throw new StartupError(`${label} accepts one repository; set AGENT_LOOP_REPOS for several`);
  }
  return trimmed;
}
