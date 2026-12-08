/** Body of a `## Title` section, without the heading. */
export function sectionBody(markdown: string, title: string): string {
  const lines = markdown.split(/\r?\n/);
  const header = `## ${title}`.toLowerCase();
  const start = lines.findIndex((line) => line.trim().toLowerCase() === header);
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i]?.startsWith("## ")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n").trim();
}

/** Problem, approach, files, and tests, for the plan confirmation prompt. */
export function planExcerpt(plan: string): string {
  const text = [
    "## Problem",
    "",
    sectionBody(plan, "Problem") || "(empty)",
    "",
    "## Approach",
    "",
    sectionBody(plan, "Approach") || "(empty)",
    "",
    "## Files to change",
    "",
    sectionBody(plan, "Files to change") || "(empty)",
    "",
    "## Test plan",
    "",
    sectionBody(plan, "Test plan") || "(empty)",
  ].join("\n");
  return text.length <= 4_000 ? text : `${text.slice(0, 4_000)}\n…`;
}

/** Paths named in the plan's Files to change section. */
export function plannedPaths(plan: string): string[] {
  const body = sectionBody(plan, "Files to change");
  const found = new Set<string>();
  for (const match of body.matchAll(/`([^`]+)`/g)) {
    const token = cleanPath(match[1] ?? "");
    if (token && looksLikePath(token)) found.add(token);
  }
  for (const line of body.split("\n")) {
    const plain = line.replace(/`[^`]*`/g, " ");
    for (const match of plain.matchAll(/(?:^|[\s:(])((?:[\w.@-]+\/)+[\w.@-]*|[\w.@-]+\.[A-Za-z0-9]+)/g)) {
      const token = cleanPath(match[1] ?? "");
      if (token && looksLikePath(token)) found.add(token);
    }
  }
  return [...found];
}

/**
 * Changed paths that the plan does not name.
 * The plan file itself is always in scope.
 */
export function pathsOutsidePlan(plan: string, changed: string[], planPath: string): string[] {
  const planned = plannedPaths(plan);
  return changed.filter((file) => {
    const rel = cleanPath(file);
    if (rel === planPath) return false;
    return !planned.some((item) => covers(item, rel));
  });
}

function covers(planned: string, rel: string): boolean {
  if (rel === planned) return true;
  const asDir = planned.endsWith("/") ? planned : planned.includes(".") ? "" : `${planned}/`;
  return asDir !== "" && rel.startsWith(asDir);
}

function cleanPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/[),:;]+$/, "");
}

function looksLikePath(value: string): boolean {
  if (value.includes(" ")) return false;
  return value.includes("/") || /\.[A-Za-z0-9]+$/.test(value);
}
