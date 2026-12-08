import type { Review, Verdict } from "./types.js";

/** Context the next review part sees: verdict and summary of every part already reviewed. */
export function priorReviewNotes(prior: Array<{ index: number; files: string[]; review: Review }>): string {
  if (prior.length === 0) return "";
  const lines = ["Previously reviewed parts (context only; do not re-review them):"];
  for (const part of prior) {
    const files = part.files.length > 0 ? part.files.join(", ") : "(no files)";
    const summary = clip(part.review.summary.trim() || "(no summary)", 1_500);
    lines.push(`Part ${part.index} (${files}): ${part.review.verdict} — ${summary}`);
    for (const change of part.review.codeChanges) {
      lines.push(`- code ${change.path}: ${clip(change.change, 300)}`);
    }
    for (const change of part.review.planChanges) {
      lines.push(`- plan ${change.section}: ${clip(change.change, 300)}`);
    }
  }
  return clip(lines.join("\n"), 8_000);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** One verdict for every part. Any changes_requested wins, and the notes are kept. */
export function mergeReviews(parts: Review[]): Review {
  const first = parts[0];
  if (!first) {
    return { verdict: "approve", summary: "", planChanges: [], codeChanges: [] };
  }
  if (parts.length === 1) return first;
  return {
    verdict: parts.every((part) => part.verdict === "approve") ? "approve" : "changes_requested",
    summary: parts
      .map((part, index) => `Part ${index + 1}: ${part.summary.trim()}`)
      .filter((line) => !line.endsWith(":"))
      .join("\n"),
    planChanges: parts.flatMap((part) => part.planChanges),
    codeChanges: parts.flatMap((part) => part.codeChanges),
  };
}

export type ParseReviewResult =
  | { ok: true; review: Review }
  | { ok: false; error: string };

const VERDICTS = new Set<Verdict>(["approve", "changes_requested"]);

export function parseReview(text: string): ParseReviewResult {
  const raw = extractJson(text);
  if (raw === undefined) {
    return { ok: false, error: "no JSON object in the reviewer reply" };
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `invalid JSON: ${message}` };
  }

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "review JSON must be an object" };
  }

  const record = value as Record<string, unknown>;
  if (typeof record.verdict !== "string" || !VERDICTS.has(record.verdict as Verdict)) {
    return {
      ok: false,
      error: 'verdict must be "approve" or "changes_requested"',
    };
  }

  const summary = record.summary === undefined ? "" : record.summary;
  if (typeof summary !== "string") {
    return { ok: false, error: "summary must be a string" };
  }

  const planChanges = readNamedChanges(record.planChanges, "planChanges", "section");
  if (!planChanges.ok) return planChanges;
  const codeChanges = readNamedChanges(record.codeChanges, "codeChanges", "path");
  if (!codeChanges.ok) return codeChanges;

  return {
    ok: true,
    review: {
      verdict: record.verdict as Verdict,
      summary,
      planChanges: planChanges.items.map((item) => ({ section: item.name, change: item.change })),
      codeChanges: codeChanges.items.map((item) => ({ path: item.name, change: item.change })),
    },
  };
}

function extractJson(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (candidate.startsWith("{") && candidate.endsWith("}")) return candidate;

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  return candidate.slice(start, end + 1);
}

function readNamedChanges(
  value: unknown,
  label: string,
  key: "section" | "path",
): { ok: true; items: Array<{ name: string; change: string }> } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, items: [] };
  if (!Array.isArray(value)) return { ok: false, error: `${label} must be an array` };

  const items: Array<{ name: string; change: string }> = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `${label} entries must be objects` };
    }
    const record = entry as Record<string, unknown>;
    if (typeof record[key] !== "string" || typeof record.change !== "string") {
      return { ok: false, error: `${label} entries need string "${key}" and "change"` };
    }
    items.push({ name: record[key], change: record.change });
  }
  return { ok: true, items };
}
