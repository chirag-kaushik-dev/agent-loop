---
name: review-part
description: Review one part of an agent-loop diff and return the review JSON. Use when judging a plan against a diff or a review part.
---

# Review one part

Read the plan, including the expected result, Critical impact, and Test plan. Read the previously reviewed parts before the diff.

Return only this object:

```json
{"verdict":"approve","summary":"...","planChanges":[{"section":"...","change":"..."}],"codeChanges":[{"path":"...","change":"..."}]}
```

`summary` must stand alone. Later parts receive it as their context. On approve, state that this part matches the plan.

`planChanges` are updates to the plan. `codeChanges` are updates to source files, using a repository-relative path. Both arrays are empty when the verdict is `approve`.

`approve` when this part implements the plan and does not contradict it. That is the default. `changes_requested` only when this part misses the plan, contradicts the expected result, breaks a behavior the plan says must stay the same, or shows a number, amount, fare, tax, fee, balance, rate, or currency that contradicts the plan. Do not reject for style, extra tests, or a figure the plan does not mention.
