---
name: implement-plan
description: Implement an agent-loop plan in the working tree. Use when applying the plan or a reviewer's code changes.
---

# Implement the plan

1. Read the plan, including the expected result, Approach, Critical impact, Files to change, and Test plan.
2. Read the repositories you are changing, including the `docs/` pages the plan names.
3. Find an existing component, helper, or type that already does part of the work, and use it.
4. Edit only the listed files, or a file the current prompt adds. Keep behavior outside the requirement, and every Critical impact item, unchanged unless the plan says to change it.
5. Run `go test` for each package you changed, and for no other package. Skip a repository you did not change.
6. Stop with the changes in the working tree. The orchestrator commits.
