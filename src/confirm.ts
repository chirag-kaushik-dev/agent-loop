/** A blank answer, or anything other than y/yes, declines the push. */
export function acceptedPushAnswer(answer: string): boolean {
  const value = answer.trim().toLowerCase();
  return value === "y" || value === "yes";
}
