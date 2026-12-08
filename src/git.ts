import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { StartupError } from "./errors.js";
import { redactSecretDiff, secretFindings } from "./secrets.js";
import type { GitClient } from "./types.js";

const execFileAsync = promisify(execFile);

export const DIFF_BYTE_LIMIT = 80_000;

const SECRET_BASENAMES = new Set([
  ".env",
  "credentials.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);

const SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".keystore"];

export function isSecretPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = normalized.split("/").pop() ?? normalized;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (SECRET_BASENAMES.has(base)) return true;
  if (SECRET_SUFFIXES.some((suffix) => base.endsWith(suffix))) return true;
  if (base === "service-account.json" || base.endsWith("-credentials.json")) return true;
  return normalized.split("/").includes("secrets");
}

export function partitionChanges(paths: string[]): { stage: string[]; blocked: string[] } {
  const stage: string[] = [];
  const blocked: string[] = [];
  for (const filePath of paths) {
    if (isSecretPath(filePath)) blocked.push(filePath);
    else stage.push(filePath);
  }
  return { stage, blocked };
}

export function parsePorcelain(porcelain: string): string[] {
  const paths: string[] = [];
  for (const line of porcelain.split("\n")) {
    if (line.length < 4) continue;
    const rest = line.slice(3).trim();
    const renamed = rest.split(" -> ");
    const target = renamed[renamed.length - 1] ?? rest;
    paths.push(unquote(target));
  }
  return paths;
}

export function capDiff(diff: string, maxBytes = DIFF_BYTE_LIMIT): string {
  return capDiffResult(diff, maxBytes).text;
}

export interface DiffPart {
  text: string;
  files: string[];
}

/**
 * Split a diff into pieces that each fit in a review prompt.
 * Every byte of the diff is in some piece. A file larger than the limit is
 * split into numbered windows of that same file.
 */
export function splitDiff(diff: string, maxBytes = DIFF_BYTE_LIMIT): DiffPart[] {
  if (!diff.trim()) return [{ text: "(no diff)", files: [] }];
  if (Buffer.byteLength(diff) <= maxBytes) return [{ text: diff, files: diffFilePaths(diff) }];

  const parts: DiffPart[] = [];
  let current = "";
  let files: string[] = [];
  const flush = (): void => {
    if (!current) return;
    parts.push({ text: current, files });
    current = "";
    files = [];
  };

  for (const chunk of diff.split(/(?=^diff --git )/m)) {
    if (!chunk) continue;
    const file = chunk.match(/^diff --git a\/.*? b\/(.+)$/m)?.[1] ?? "(preamble)";
    if (Buffer.byteLength(chunk) > maxBytes) {
      flush();
      parts.push(...windowChunk(chunk, file, maxBytes));
      continue;
    }
    if (current && Buffer.byteLength(current) + Buffer.byteLength(chunk) > maxBytes) flush();
    current += chunk;
    files = [...files, file];
  }
  flush();
  return parts.length > 0 ? parts : [{ text: diff, files: diffFilePaths(diff) }];
}

function windowChunk(chunk: string, file: string, maxBytes: number): DiffPart[] {
  const headerLine = chunk.match(/^(diff --git .+)/)?.[1] ?? `diff --git a/${file} b/${file}`;
  const body = chunk.startsWith(`${headerLine}\n`) ? chunk.slice(headerLine.length + 1) : chunk;
  const overhead = Buffer.byteLength(`${headerLine}\n# ${file} review window 999 of 999\n`);
  const budget = Math.max(1, maxBytes - overhead);
  const slices: string[] = [];
  let rest = body;
  while (rest.length > 0) {
    const taken = takeBytes(rest, budget);
    const head = taken.head || rest.slice(0, 1);
    slices.push(head);
    rest = taken.head ? taken.rest : rest.slice(1);
  }
  return slices.map((slice, index) => ({
    text: `${headerLine}\n# ${file} review window ${index + 1} of ${slices.length}\n${slice}`,
    files: [file],
  }));
}

function takeBytes(text: string, maxBytes: number): { head: string; rest: string } {
  if (Buffer.byteLength(text) <= maxBytes) return { head: text, rest: "" };
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return { head: text.slice(0, low), rest: text.slice(low) };
}

function diffFilePaths(diff: string): string[] {
  return [...diff.matchAll(/^diff --git a\/.*? b\/(.+)$/gm)].map((match) => match[1] ?? "").filter(Boolean);
}

/** Cap a diff and name every file the reviewer will not see. */
export function capDiffResult(diff: string, maxBytes = DIFF_BYTE_LIMIT): { text: string; omitted: string[] } {
  if (Buffer.byteLength(diff) <= maxBytes) return { text: diff, omitted: [] };

  const chunks = diff.split(/(?=^diff --git )/m);
  let out = "";
  const omitted: string[] = [];
  for (const chunk of chunks) {
    if (!chunk) continue;
    const filePath = chunk.match(/^diff --git a\/.*? b\/(.+)$/m)?.[1];
    if (Buffer.byteLength(out) + Buffer.byteLength(chunk) > maxBytes) {
      omitted.push(filePath ?? "(undelimited diff)");
      continue;
    }
    out += chunk;
  }

  if (!out) out = diff.slice(0, maxBytes);
  if (omitted.length === 0) return { text: out, omitted };
  return {
    text: `${out}\n\n[diff truncated to ${maxBytes} bytes; remaining files: ${omitted.join(", ")}]\n`,
    omitted,
  };
}

/** File paths named by a truncation note. A full diff returns an empty list. */
export function omittedDiffFiles(diff: string): string[] {
  const found: string[] = [];
  for (const match of diff.matchAll(/\[diff truncated to \d+ bytes; remaining files: ([^\]]+)\]/g)) {
    for (const file of (match[1] ?? "").split(",")) {
      const name = file.trim();
      if (name) found.push(name);
    }
  }
  return found;
}

export async function guardHead(
  git: Pick<GitClient, "head" | "resetMixed">,
  repo: string,
  action: () => Promise<void>,
): Promise<boolean> {
  const before = await git.head(repo);
  let reset = false;
  try {
    await action();
  } finally {
    const after = await git.head(repo);
    if (after !== before) {
      await git.resetMixed(repo, before);
      reset = true;
    }
  }
  return reset;
}

/** Restore any selected repository whose HEAD moved during the action. */
export async function guardHeads(
  git: Pick<GitClient, "head" | "resetMixed">,
  repos: string[],
  action: () => Promise<void>,
): Promise<string[]> {
  const before = new Map<string, string>();
  for (const repo of repos) before.set(repo, await git.head(repo));
  const reset: string[] = [];
  try {
    await action();
  } finally {
    for (const repo of repos) {
      const prior = before.get(repo);
      if (prior !== undefined && (await git.head(repo)) !== prior) {
        await git.resetMixed(repo, prior);
        reset.push(repo);
      }
    }
  }
  return reset;
}

export class ExecGit implements GitClient {
  async assertClean(repo: string): Promise<void> {
    const status = await this.git(repo, ["status", "--porcelain"]);
    if (status.trim()) {
      throw new StartupError(`working tree is not clean:\n${status.trim()}`);
    }
  }

  async defaultBranch(repo: string): Promise<string> {
    try {
      const ref = await this.git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
      const name = ref.trim().replace(/^origin\//, "");
      if (name) return name;
    } catch {
      // Fall through to main when the checkout has no origin HEAD.
    }
    return "main";
  }

  async branchExists(repo: string, branch: string): Promise<boolean> {
    try {
      await this.git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  async createBranch(repo: string, branch: string, base: string): Promise<void> {
    try {
      await this.git(repo, ["checkout", "-b", branch, base]);
    } catch (err) {
      throw new StartupError(`failed to create branch ${branch} from ${base}: ${errorMessage(err)}`);
    }
  }

  async commonDir(repo: string): Promise<string> {
    const raw = (await this.git(repo, ["rev-parse", "--git-common-dir"])).trim();
    return path.resolve(repo, raw);
  }

  async pullBase(repo: string, branch: string): Promise<string> {
    const name = branch.trim().replace(/^origin\//, "");
    if (!name || name.includes("..") || name.includes(" ")) {
      throw new StartupError(`invalid base branch: ${branch}`);
    }
    try {
      await this.git(repo, ["fetch", "origin", name]);
    } catch (err) {
      throw new StartupError(`failed to fetch origin/${name} in ${repo}: ${errorMessage(err)}`);
    }

    const remote = `origin/${name}`;
    let head = "";
    try {
      head = (await this.git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    } catch {
      head = "";
    }

    if (head === name) {
      const status = await this.git(repo, ["status", "--porcelain"]);
      if (!status.trim()) {
        try {
          await this.git(repo, ["pull", "--ff-only", "origin", name]);
        } catch (err) {
          throw new StartupError(`failed to pull ${name} in ${repo}: ${errorMessage(err)}`);
        }
      }
    } else {
      try {
        await this.git(repo, ["merge-base", "--is-ancestor", name, remote]);
        await this.git(repo, ["fetch", "origin", `${name}:${name}`]);
      } catch {
        // The local base is missing or has commits the remote does not.
        // The worktree still starts at the remote tip.
      }
    }
    return remote;
  }

  async revParse(repo: string, ref: string): Promise<string> {
    return (await this.git(repo, ["rev-parse", ref])).trim();
  }

  async addWorktree(origin: string, worktree: string, branch: string, startPoint: string): Promise<void> {
    await mkdir(path.dirname(worktree), { recursive: true });
    try {
      await this.git(origin, ["worktree", "add", "-b", branch, worktree, startPoint]);
    } catch (err) {
      throw new StartupError(`failed to add worktree ${worktree} on ${branch}: ${errorMessage(err)}`);
    }
  }

  async attachWorktree(origin: string, worktree: string, branch: string): Promise<void> {
    await mkdir(path.dirname(worktree), { recursive: true });
    try {
      await this.git(origin, ["worktree", "add", worktree, branch]);
    } catch (err) {
      throw new StartupError(`failed to attach worktree ${worktree} at ${branch}: ${errorMessage(err)}`);
    }
  }

  async removeWorktree(origin: string, worktree: string): Promise<void> {
    try {
      await this.git(origin, ["worktree", "remove", "--force", worktree]);
    } catch (err) {
      throw new StartupError(`failed to remove worktree ${worktree}: ${errorMessage(err)}`);
    }
  }

  async isWorktree(dir: string): Promise<boolean> {
    try {
      const inside = (await this.git(dir, ["rev-parse", "--is-inside-work-tree"])).trim();
      return inside === "true";
    } catch {
      return false;
    }
  }

  async exec(repo: string, args: string[]): Promise<{ exitCode: number; output: string }> {
    const [bin, ...rest] = args;
    if (!bin) return { exitCode: 127, output: "empty command" };
    try {
      const { stdout, stderr } = await execFileAsync(bin, rest, {
        cwd: repo,
        maxBuffer: 4 * 1024 * 1024,
      });
      return { exitCode: 0, output: joinOutput(stdout, stderr) };
    } catch (err) {
      const code = err !== null && typeof err === "object" && "code" in err ? err.code : 1;
      const stdout = textField(err, "stdout");
      const stderr = textField(err, "stderr");
      const message = stdout || stderr ? "" : errorMessage(err);
      return {
        exitCode: typeof code === "number" ? code : 127,
        output: joinOutput(stdout, stderr || message),
      };
    }
  }

  async checkout(repo: string, branch: string): Promise<void> {
    try {
      await this.git(repo, ["checkout", branch]);
    } catch (err) {
      throw new StartupError(`failed to checkout ${branch}: ${errorMessage(err)}`);
    }
  }

  async deleteBranch(repo: string, branch: string): Promise<void> {
    await this.git(repo, ["branch", "-D", branch]);
  }

  async head(repo: string): Promise<string> {
    return (await this.git(repo, ["rev-parse", "HEAD"])).trim();
  }

  async resetMixed(repo: string, sha: string): Promise<void> {
    await this.git(repo, ["reset", "--mixed", sha]);
  }

  async commitsAhead(repo: string, base: string): Promise<number> {
    const count = await this.git(repo, ["rev-list", "--count", `${base}..HEAD`]);
    return Number(count.trim()) || 0;
  }

  async collectDiff(repo: string, base: string): Promise<string> {
    const parts: string[] = [];
    const committed = await this.git(repo, ["diff", `${base}...HEAD`]);
    const staged = await this.git(repo, ["diff", "--cached"]);
    const unstaged = await this.git(repo, ["diff"]);
    if (committed.trim()) parts.push(redactSecretDiff(committed));
    if (staged.trim()) parts.push(redactSecretDiff(staged));
    if (unstaged.trim()) parts.push(redactSecretDiff(unstaged));

    for (const filePath of await this.untrackedPaths(repo)) {
      if (isSecretPath(filePath)) {
        parts.push(`diff --git a/${filePath} b/${filePath}\n# secret path omitted\n`);
        continue;
      }
      const absolute = path.join(repo, filePath);
      const buffer = await readFile(absolute).catch(() => undefined);
      if (!buffer) continue;
      if (buffer.includes(0)) {
        parts.push(`diff --git a/${filePath} b/${filePath}\n# binary file omitted\n`);
        continue;
      }
      const text = buffer.subarray(0, 32_000).toString("utf8");
      if (secretFindings(text).length > 0) {
        parts.push(`diff --git a/${filePath} b/${filePath}\n# secret content omitted\n`);
        continue;
      }
      const note = buffer.length > 32_000 ? "\n# file truncated\n" : "\n";
      parts.push(`diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n${text}${note}`);
    }

    return parts.join("\n");
  }

  async changedPaths(repo: string, base: string): Promise<string[]> {
    const tracked = (await this.git(repo, ["diff", "--name-only", base]))
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const untracked = await this.untrackedPaths(repo);
    return [...new Set([...tracked, ...untracked])];
  }

  async commit(repo: string, message: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.git(repo, ["add", "--", ...paths]);
    await this.git(repo, ["commit", "-m", message]);
  }

  async push(repo: string): Promise<void> {
    await this.git(repo, ["push", "-u", "origin", "HEAD"]);
  }

  async readFile(repo: string, relPath: string): Promise<string> {
    return readFile(path.join(repo, relPath), "utf8");
  }

  async fileExists(repo: string, relPath: string): Promise<boolean> {
    try {
      await readFile(path.join(repo, relPath));
      return true;
    } catch {
      return false;
    }
  }

  private async untrackedPaths(repo: string): Promise<string[]> {
    const output = await this.git(repo, ["ls-files", "--others", "--exclude-standard"]);
    return output
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  private async git(repo: string, args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync("git", args, {
        cwd: repo,
        maxBuffer: 20 * 1024 * 1024,
      });
      return stdout;
    } catch (err) {
      const message = errorMessage(err);
      if (args[0] === "show-ref") throw err;
      if (
        args[0] === "status" ||
        args[0] === "symbolic-ref" ||
        args[0] === "rev-parse" ||
        args[0] === "diff" ||
        args[0] === "ls-files" ||
        args[0] === "rev-list"
      ) {
        throw new StartupError(`git ${args.join(" ")} failed: ${message}`);
      }
      throw err;
    }
  }
}

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function joinOutput(stdout: string, stderr: string): string {
  return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
}

function textField(err: unknown, field: "stdout" | "stderr"): string {
  if (err !== null && typeof err === "object" && field in err) {
    const value = err[field as keyof typeof err];
    if (typeof value === "string") return value;
  }
  return "";
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string" && err.stderr.trim()) {
    return err.stderr.trim();
  }
  return err instanceof Error ? err.message : String(err);
}
