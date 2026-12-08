import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { RunFailure, StartupError } from "./errors.js";
import type { PrClient, PrCreateInput, TestEvidence } from "./types.js";

const execFileAsync = promisify(execFile);

/** Stay under GitHub's pull request body limit with room for the other sections. */
export const PLAN_BODY_LIMIT = 40_000;

export function buildPrBody(input: {
  taskTitle: string;
  taskBody: string;
  planPath: string;
  plan: string;
  reviewSummary: string;
  tests?: TestEvidence[];
}): string {
  const plan =
    input.plan.length <= PLAN_BODY_LIMIT
      ? input.plan
      : `${input.plan.slice(0, PLAN_BODY_LIMIT)}\n\n[plan truncated; full text is in ${input.planPath}]`;

  return [
    `## Task`,
    "",
    input.taskTitle,
    "",
    input.taskBody.trim(),
    "",
    `## Plan`,
    "",
    `Source: \`${input.planPath}\``,
    "",
    plan.trim(),
    "",
    `## Review`,
    "",
    input.reviewSummary.trim() || "Approved.",
    "",
    `## Tests`,
    "",
    formatTests(input.tests ?? []),
    "",
  ].join("\n");
}

function formatTests(tests: TestEvidence[]): string {
  if (tests.length === 0) return "No test run recorded.";
  return tests
    .map((item) => {
      const output = item.output.trim() || "(no output)";
      return [`### \`${item.repo}\``, "", `\`${item.command}\` exited ${item.exitCode}`, "", "```", output, "```"].join("\n");
    })
    .join("\n\n");
}

export class GhPr implements PrClient {
  async assertAuth(): Promise<void> {
    try {
      await execFileAsync("gh", ["auth", "status"], { maxBuffer: 1024 * 1024 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new StartupError(`gh auth status failed: ${message}`);
    }
  }

  async create(input: PrCreateInput): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "agent-loop-pr-"));
    const bodyFile = path.join(dir, "body.md");
    try {
      await writeFile(bodyFile, input.body, "utf8");
      const { stdout } = await execFileAsync(
        "gh",
        ["pr", "create", "--draft", "--base", input.base, "--title", input.title, "--body-file", bodyFile],
        { cwd: input.repo, maxBuffer: 1024 * 1024 },
      );
      const url = stdout
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith("http"));
      if (!url) {
        throw new RunFailure(`gh pr create did not return a URL: ${stdout.trim()}`);
      }
      return url;
    } catch (err) {
      if (err instanceof RunFailure) throw err;
      const message = stderrOf(err);
      throw new RunFailure(`gh pr create failed: ${message}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

function stderrOf(err: unknown): string {
  if (err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string" && err.stderr.trim()) {
    return err.stderr.trim();
  }
  return err instanceof Error ? err.message : String(err);
}
