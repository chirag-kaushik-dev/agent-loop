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

`summary` must stand alone. Later parts receive it as their context. When this part contains a number, calculation, or financial entity, say in the summary that you double-checked it and what you compared it with.

`planChanges` are updates to the plan. `codeChanges` are updates to source files, using a repository-relative path. Use empty arrays when you have none.

`changes_requested` when the part misses the plan, breaks behavior outside the requirement, breaks a Critical impact item, leaves a failing check unfixed, or has a wrong number, calculation, amount, fare, tax, fee, balance, rate, rounding, or currency. `approve` when this part matches the plan, leaves other features intact, and those figures are correct.
