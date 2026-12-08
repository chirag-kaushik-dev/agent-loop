import type { Review, TestEvidence } from "./types.js";

export interface ContentFinding {
  path: string;
  rules: string[];
}

/** Force changes_requested when tests, secret contents, or unplanned paths fail. */
export function applyOrchestratorGates(
  review: Review,
  gate: { findings: ContentFinding[]; unbound: string[]; tests: TestEvidence[] },
): Review {
  const notes: string[] = [];
  const planChanges = [...review.planChanges];
  const codeChanges = [...review.codeChanges];

  if (gate.findings.length > 0) {
    const described = gate.findings.map((finding) => `${finding.path} (${finding.rules.join(", ")})`).join("; ");
    notes.push(`Secret content must be removed before commit: ${described}`);
    for (const finding of gate.findings) {
      codeChanges.push({
        path: finding.path,
        change: `Remove ${finding.rules.join(", ")} material. Do not commit the secret value.`,
      });
    }
  }

  if (gate.unbound.length > 0) {
    notes.push(`Paths outside the plan must be added to Files to change or reverted: ${gate.unbound.join(", ")}`);
    planChanges.push({
      section: "Files to change",
      change: `Account for ${gate.unbound.join(", ")} or drop those files from the diff.`,
    });
  }

  const failed = gate.tests.filter((item) => item.exitCode !== 0);
  if (failed.length > 0) {
    notes.push(failed.map((item) => `\`${item.command}\` in ${item.repo} exited ${item.exitCode}`).join("; "));
    codeChanges.push({ path: "(tests)", change: "Make the orchestrator test command exit 0." });
  }

  if (notes.length === 0) return review;
  return {
    ...review,
    verdict: "changes_requested",
    summary: [review.summary.trim(), ...notes].filter(Boolean).join("\n"),
    planChanges,
    codeChanges,
  };
}

export function formatChecks(tests: TestEvidence[], findings: ContentFinding[], unbound: string[]): string {
  const lines: string[] = [];
  for (const item of tests) {
    lines.push(`${item.repo}: \`${item.command}\` exited ${item.exitCode}`);
    if (item.output) lines.push(item.output);
  }
  for (const finding of findings) {
    lines.push(`secret content in ${finding.path}: ${finding.rules.join(", ")}`);
  }
  if (unbound.length > 0) lines.push(`paths outside the plan: ${unbound.join(", ")}`);
  return lines.join("\n") || "(none)";
}
