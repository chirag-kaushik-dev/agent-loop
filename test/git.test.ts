import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { capDiff, capDiffResult, DIFF_BYTE_LIMIT, ExecGit, guardHead, isSecretPath, omittedDiffFiles, parsePorcelain, partitionChanges, splitDiff } from "../src/git.ts";
import { GitDirLock } from "../src/lock.ts";
import { StartupError } from "../src/errors.ts";

const execFileAsync = promisify(execFile);

test("secret paths are refused and ordinary paths are staged", () => {
  assert.equal(isSecretPath(".env"), true);
  assert.equal(isSecretPath("config/.env.local"), true);
  assert.equal(isSecretPath("keys/service.pem"), true);
  assert.equal(isSecretPath("certs/app.key"), true);
  assert.equal(isSecretPath("credentials.json"), true);
  assert.equal(isSecretPath("deploy/secrets/token.txt"), true);
  assert.equal(isSecretPath("cmd/book/handler.go"), false);

  const split = partitionChanges([".env", "cmd/book/handler.go", "id_rsa", "docs/agent-loop/plan.md"]);
  assert.deepEqual(split.blocked, [".env", "id_rsa"]);
  assert.deepEqual(split.stage, ["cmd/book/handler.go", "docs/agent-loop/plan.md"]);
});

test("porcelain lines keep the new path of a rename", () => {
  const paths = parsePorcelain(' M cmd/a.go\n?? docs/plan.md\nR  old.go -> new.go\n?? "docs/a file.md"\n');
  assert.deepEqual(paths, ["cmd/a.go", "docs/plan.md", "new.go", "docs/a file.md"]);
});

test("capDiff keeps earlier files and lists the rest", () => {
  const first = `diff --git a/a.go b/a.go\n${"a".repeat(50)}\n`;
  const second = `diff --git a/b.go b/b.go\n${"b".repeat(50)}\n`;
  const capped = capDiff(first + second, Buffer.byteLength(first) + 10);
  assert.match(capped, /a\.go/);
  assert.match(capped, /remaining files: b\.go/);
  assert.equal(capped.includes("b".repeat(50)), false);
  assert.deepEqual(capDiffResult(first + second, Buffer.byteLength(first) + 10).omitted, ["b.go"]);
  assert.deepEqual(omittedDiffFiles(capped), ["b.go"]);
  assert.deepEqual(omittedDiffFiles(first), []);
});

test("splitDiff covers every byte of a large file", () => {
  const body = "y".repeat(DIFF_BYTE_LIMIT);
  const diff = `diff --git a/main.go b/main.go\n+${body}\n`;
  const parts = splitDiff(diff, 20_000);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(Buffer.byteLength(part.text) <= 20_000);
    assert.deepEqual(part.files, ["main.go"]);
  }
  const rebuilt = parts.map((part) => part.text.replace(/^diff --git .+\n# main\.go review window \d+ of \d+\n/, "")).join("");
  assert.equal(rebuilt, `+${body}\n`);
});

test("guardHead mixed-resets when the action creates a commit", async () => {
  const repo = await initRepo();
  const git = new ExecGit();
  const before = await git.head(repo);

  await guardHead(git, repo, async () => {
    await writeFile(path.join(repo, "note.txt"), "changed\n");
    await gitCommit(repo, ["note.txt"], "agent commit");
  });

  assert.equal(await git.head(repo), before);
  assert.equal(await readFile(path.join(repo, "note.txt"), "utf8"), "changed\n");
});

test("guardHead mixed-resets when the action commits and then throws", async () => {
  const repo = await initRepo();
  const git = new ExecGit();
  const before = await git.head(repo);

  await assert.rejects(
    () =>
      guardHead(git, repo, async () => {
        await writeFile(path.join(repo, "note.txt"), "changed\n");
        await gitCommit(repo, ["note.txt"], "agent commit");
        throw new Error("boom");
      }),
    /boom/,
  );

  assert.equal(await git.head(repo), before);
  assert.equal(await readFile(path.join(repo, "note.txt"), "utf8"), "changed\n");
});

test("changed paths include a new file and a secret file stays identifiable", async () => {
  const repo = await initRepo();
  const git = new ExecGit();
  await writeFile(path.join(repo, "main.go"), "package main\n");
  await writeFile(path.join(repo, ".env"), "TOKEN=secret\n");
  const paths = await git.changedPaths(repo, "main");
  assert.ok(paths.includes("main.go"));
  assert.ok(paths.includes(".env"));
  const split = partitionChanges(paths);
  assert.deepEqual(split.stage, ["main.go"]);
  assert.deepEqual(split.blocked, [".env"]);
});

test("a worktree leaves the original checkout on its current branch", async () => {
  const repo = await initRepo();
  const git = new ExecGit();
  const before = await git.head(repo);
  const parent = await mkdtemp(path.join(tmpdir(), "agent-loop-wt-"));
  const worktree = path.join(parent, "tree");
  await git.addWorktree(repo, worktree, "agent/task", "main");

  assert.equal(await git.head(repo), before);
  assert.equal(await git.isWorktree(worktree), true);
  await writeFile(path.join(worktree, "note.txt"), "only in the worktree\n");
  await git.assertClean(repo);

  await git.removeWorktree(repo, worktree);
  assert.equal(await git.isWorktree(worktree), false);
  assert.equal(await git.branchExists(repo, "agent/task"), true);
});

test("pullBase fast-forwards the base branch before a worktree is created", async () => {
  const origin = await initRepo();
  const parent = await mkdtemp(path.join(tmpdir(), "agent-loop-clone-"));
  const clone = path.join(parent, "clone");
  await execFileAsync("git", ["clone", origin, clone]);
  await execFileAsync("git", ["checkout", "-b", "feature"], { cwd: clone });
  const feature = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: clone })).stdout.trim();

  await writeFile(path.join(origin, "extra.txt"), "remote\n");
  await gitCommit(origin, ["extra.txt"], "remote commit");

  const git = new ExecGit();
  const start = await git.pullBase(clone, "main");
  assert.equal(start, "origin/main");
  assert.equal((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: clone })).stdout.trim(), feature);
  const localMain = (await execFileAsync("git", ["rev-parse", "main"], { cwd: clone })).stdout.trim();
  const remoteMain = (await execFileAsync("git", ["rev-parse", "origin/main"], { cwd: clone })).stdout.trim();
  const originHead = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: origin })).stdout.trim();
  assert.equal(localMain, originHead);
  assert.equal(remoteMain, originHead);

  const worktree = path.join(parent, "tree");
  await git.addWorktree(clone, worktree, "agent/task", start);
  assert.equal(await git.head(worktree), originHead);
});

test("a second run cannot lock a checkout that is already in use", async () => {
  const repo = await initRepo();
  const git = new ExecGit();
  const first = new GitDirLock(git);
  const second = new GitDirLock(git);
  await first.acquire(repo, "run-a");
  await assert.rejects(() => second.acquire(repo, "run-b"), StartupError);
  await first.release(repo);
  await second.acquire(repo, "run-b");
  await second.release(repo);
});

async function initRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), "agent-loop-git-"));
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repo });
  await writeFile(path.join(repo, "README.md"), "seed\n");
  await gitCommit(repo, ["README.md"], "seed");
  return repo;
}

async function gitCommit(repo: string, files: string[], message: string): Promise<void> {
  await execFileAsync("git", ["add", "--", ...files], { cwd: repo });
  await execFileAsync(
    "git",
    ["-c", "user.email=agent-loop@example.com", "-c", "user.name=agent-loop", "commit", "-m", message],
    { cwd: repo },
  );
}
