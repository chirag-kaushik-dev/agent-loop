import type { GitClient } from "./types.js";

/** Last `max` characters, so a failure summary at the end of a test log is kept. */
export function outputTail(text: string, max = 2_000): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(trimmed.length - max);
}

/**
 * Command the orchestrator runs when the operator did not set one.
 * A Makefile `test` target wins, then `go test ./...`, then `npm test`.
 */
export async function discoverTestCommand(git: Pick<GitClient, "fileExists" | "readFile">, repo: string): Promise<string[] | null> {
  if (await git.fileExists(repo, "Makefile")) {
    const makefile = await git.readFile(repo, "Makefile");
    if (/^test:/m.test(makefile)) return ["make", "test"];
  }
  if (await git.fileExists(repo, "go.mod")) return ["go", "test", "./..."];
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
