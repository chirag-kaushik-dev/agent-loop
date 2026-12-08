---
name: write-plan
description: Write or revise an agent-loop plan from a task. Use when creating the plan file or applying review feedback to the plan.
---

# Write the plan

Read each selected repository first, especially `docs/` and `docs/product`. Read the task or issue in the prompt. Then write the plan file with these sections, in this order:

## Problem

What is wrong, in the product's terms. Restate the task or issue. State the expected result. If the task already states it, use that wording. If it does not, infer it from the task description and start that sentence with "Inferred:".

## Approach

The change, and which `docs/` pages support it.

Add a "Critical impact" list. Each item is behavior another feature relies on that this change can break. Say what must stay the same, and mark every item for a careful change and a double review by the reviewer.

## Files to change

A bullet list of repository-relative paths, one file per bullet. Use a directory only when every file under it may change.

## Test plan

The tests required after the code is built. Name the command, such as `go test ./...` or `make test`. Name the tests for this feature and the tests for the dependent features called out under Critical impact.

## Review log

Start from "No review yet." On a revision, append what this round changed in the plan. Keep the expected result, Critical impact list, and Test plan current.
