import { open, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { StartupError } from "./errors.js";
import type { GitClient } from "./types.js";

export interface RunLock {
  acquire(repo: string, runId: string): Promise<void>;
  release(repo: string): Promise<void>;
}

interface LockFile {
  pid: number;
  runId: string;
}

/** Exclusive lock in the checkout's git common dir, so worktrees share it. */
export class GitDirLock implements RunLock {
  private readonly held = new Map<string, string>();

  constructor(private readonly git: Pick<GitClient, "commonDir">) {}

  async acquire(repo: string, runId: string): Promise<void> {
    const file = path.join(await this.git.commonDir(repo), "agent-loop.lock");
    const payload = JSON.stringify({ pid: process.pid, runId } satisfies LockFile);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(file, "wx");
        await handle.writeFile(payload, "utf8");
        await handle.close();
        this.held.set(repo, file);
        return;
      } catch (err) {
        if (!isAlreadyExists(err)) throw err;
        const current = parseLock(await readFile(file, "utf8").catch(() => ""));
        if (current?.runId === runId) {
          this.held.set(repo, file);
          return;
        }
        if (current && !pidAlive(current.pid)) {
          await rm(file, { force: true });
          continue;
        }
        const owner = current?.runId ?? "unknown";
        throw new StartupError(`repository is in use by run ${owner}: ${repo}`);
      }
    }
    throw new StartupError(`repository is in use: ${repo}`);
  }

  async release(repo: string): Promise<void> {
    const file = this.held.get(repo);
    if (!file) return;
    this.held.delete(repo);
    await rm(file, { force: true });
  }
}

function parseLock(raw: string): LockFile | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LockFile>;
    if (typeof parsed.pid !== "number" || typeof parsed.runId !== "string") return undefined;
    return { pid: parsed.pid, runId: parsed.runId };
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isAlreadyExists(err: unknown): boolean {
  return err !== null && typeof err === "object" && "code" in err && err.code === "EEXIST";
}
