const SECRET_RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: "private-key", pattern: /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----/ },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: "github-fine-grained", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "stripe-live-key", pattern: /\bsk_live_[A-Za-z0-9]{10,}\b/ },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z\-_]{35}\b/ },
];

/** Drop diff hunks that contain a secret. The matched value is not kept. */
export function redactSecretDiff(diff: string): string {
  if (!diff.trim() || secretFindings(diff).length === 0) return diff;
  const chunks = diff.split(/(?=^diff --git )/m);
  return chunks
    .map((chunk) => {
      if (!chunk.trim() || secretFindings(chunk).length === 0) return chunk;
      const header = chunk.match(/^diff --git .+$/m)?.[0] ?? "diff --git";
      return `${header}\n# secret content omitted\n`;
    })
    .join("");
}

/** Rule names found in file text. The matched secret is not returned. */
export function secretFindings(content: string): string[] {
  if (content.includes("\u0000")) return [];
  const sample = content.length <= 500_000 ? content : `${content.slice(0, 500_000)}${content.slice(-100_000)}`;
  return SECRET_RULES.filter((rule) => rule.pattern.test(sample)).map((rule) => rule.name);
}
