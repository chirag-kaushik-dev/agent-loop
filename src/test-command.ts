import type { GitClient } from "./types.js";

/** Last `max` characters, so a failure summary at the end of a test log is kept. */
export function outputTail(text: string, max = 2_000): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(trimmed.length - max);
}

/** Go files other than the plan. Docs and markdown are not code. */
export function changedGoFiles(changed: string[], planPath: string): string[] {
  return changed.filter((file) => file !== planPath && file.endsWith(".go"));
}

/** One `go test` per directory that contains a changed Go file. */
export function goTestCommands(files: string[]): string[][] {
  const packages = new Set<string>();
  for (const file of files) {
    const slash = file.lastIndexOf("/");
    packages.add(slash === -1 ? "." : `./${file.slice(0, slash)}`);
  }
  return [...packages].sort().map((pkg) => ["go", "test", pkg]);
}

/**
 * Tests for this checkout.
 * A repository with no Go changes gets no command.
 * An explicit override runs only then, and only as given.
 * Otherwise each changed Go package is tested on its own.
 */
export function testCommandsForChanges(
  changed: string[],
  planPath: string,
  options: { goModule: boolean; override?: string[] },
): string[][] {
  const files = changedGoFiles(changed, planPath);
  if (files.length === 0) return [];
  if (options.override && options.override.length > 0) return [options.override];
  if (!options.goModule) return [];
  return goTestCommands(files);
}

/**
 * Command the orchestrator runs when the operator did not set one and the checkout is not a Go module.
 * A Makefile `test` target wins, then `npm test`.
 */
export async function discoverTestCommand(git: Pick<GitClient, "fileExists" | "readFile">, repo: string): Promise<string[] | null> {
  if (await git.fileExists(repo, "Makefile")) {
    const makefile = await git.readFile(repo, "Makefile");
    if (/^test:/m.test(makefile)) return ["make", "test"];
  }
  if (await git.fileExists(repo, "package.json")) {
    try {
      const pkg = JSON.parse(await git.readFile(repo, "package.json")) as { scripts?: { test?: unknown } };
      if (typeof pkg.scripts?.test === "string" && pkg.scripts.test.trim()) return ["npm", "test"];
    } catch {
      return null;
    }
  }
  return null;
}
