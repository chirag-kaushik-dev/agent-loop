export interface IssueCheck {
  exists: boolean;
  summary: string;
}

export type ParseIssueCheckResult = { ok: true; check: IssueCheck } | { ok: false; error: string };

/** The planner's yes-or-no on whether the pulled code still has the issue. */
export function parseIssueCheck(text: string): ParseIssueCheckResult {
  const raw = extractJson(text);
  if (raw === undefined) return { ok: false, error: "no JSON object in the planner reply" };

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `invalid JSON: ${message}` };
  }

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "issue check JSON must be an object" };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.exists !== "boolean") {
    return { ok: false, error: "exists must be true or false" };
  }
  const summary = record.summary === undefined ? "" : record.summary;
  if (typeof summary !== "string") return { ok: false, error: "summary must be a string" };
  return { ok: true, check: { exists: record.exists, summary } };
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
