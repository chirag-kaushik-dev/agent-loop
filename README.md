# agent-loop

Local Cursor agent loop for a git checkout. A planner writes a plan, an executor implements it, and a reviewer either approves or sends changes back. After approval, the orchestrator commits, pushes, and opens a pull request that includes the plan.

The orchestrator owns git. Agents do not commit, push, or open the pull request.

## Setup

```bash
cd agent-loop
npm install
cp .env.example .env
```

Set `CURSOR_API_KEY` in `.env` or the environment. Use a user API key or a team service-account key. `gh auth status` must succeed before a run, because the pull request is opened with `gh`.

A command flag overrides the matching environment variable. A variable already exported in the shell overrides the same name in `.env`.

## Run

```bash
npm run dev -- run \
  --repo "../udaan" \
  --task ./examples/task.md \
  --base main \
  --max-rounds 3
```

`--repo` limits that run to udaan. Leave it unset, and set `AGENT_LOOP_REPOS=../udaan,../milaap`, to let the task change both.

`--task` is a markdown file. `examples/task.md` is the template. Its `#` heading is the title and becomes the branch slug and the commit subject. `## Type` chooses the branch: `bug` starts `fix/<slug>`, and `task` starts `feat/<slug>`. A missing type uses `feat/`. The same run can be started from `.env` with no flags:

```bash
npm run dev -- run
```

## Flags and environment

| Flag | Environment variable | Default | Command |
| --- | --- | --- | --- |
| `--repo` | `AGENT_LOOP_REPO` | one repository; restricts the run | `run` |
| | `AGENT_LOOP_REPOS` | comma-separated checkouts; required when `--repo` is omitted | `run` |
| `--task` | `AGENT_LOOP_TASK` | required for `run` | `run` |
| `--base` | `AGENT_LOOP_BASE` | the checkout's default branch | `run` |
| `--max-rounds` | `AGENT_LOOP_MAX_ROUNDS` | `3` | `run` |
| `--model` | `AGENT_LOOP_MODEL` | `composer-2.5` | `run` |
| `--planner-model` | `AGENT_LOOP_PLANNER_MODEL` | `--model` | `run` |
| `--executor-model` | `AGENT_LOOP_EXECUTOR_MODEL` | `--model` | `run` |
| `--reviewer-model` | `AGENT_LOOP_REVIEWER_MODEL` | `--model` | `run` |
| `--confirm-plan` | `AGENT_LOOP_CONFIRM_PLAN` | ask before the executor starts | `run`, `resume` |
| `--no-confirm-plan` | `AGENT_LOOP_CONFIRM_PLAN=false` | skip the plan question | `run`, `resume` |
| `--test-cmd` | `AGENT_LOOP_TEST_CMD` | discover `make test`, `go test ./...`, or `npm test` | `run`, `resume` |
| `--run` | `AGENT_LOOP_RUN` | required for `resume` | `resume` |
| `--no-color` | `NO_COLOR` | color when stderr is a terminal | `run`, `resume` |
| | `FORCE_COLOR` | unset | `run`, `resume` |
| | `CURSOR_API_KEY` | required | `run`, `resume` |

`--no-color` forces color off, including when `FORCE_COLOR` is set. `NO_COLOR` set to any value also disables color. `FORCE_COLOR=1` keeps color when stderr is not a terminal.

A role flag wins over that role's variable. When the role flag is omitted, `AGENT_LOOP_PLANNER_MODEL`, `AGENT_LOOP_EXECUTOR_MODEL`, or `AGENT_LOOP_REVIEWER_MODEL` wins over `--model`. Empty role variables fall back to the resolved `--model`.

`--repo` accepts one path. `AGENT_LOOP_REPO` does too, and it is ignored when `--repo` is passed. A task that can touch several checkouts lists them in `AGENT_LOOP_REPOS`. The agents see every selected checkout, and each checkout that changes gets its own branch, commit, and pull request. A checkout with no changes is returned to its base branch and is not pushed.

Each selected checkout stays where it is. Before the worktree is created, the run fetches the base branch from origin. When that checkout is on the base branch and its tree is clean, it fast-forwards the branch with `git pull --ff-only`. Otherwise it fast-forwards the local base ref when that can be done without switching branches. The new branch starts at `origin/<base>`. The run creates `fix/<slug>` or `feat/<slug>` in a git worktree under `runs/<id>/worktrees/` and locks the checkout until the process exits. A second run against the same checkout fails while that lock is held.

After the pull, the planner checks whether the issue is still in that code. If it is not, the run stops and the local branches are removed. If it is, the planner writes `agent-loop/plans/<date>-<slug>.md`. It does not write that file into a service repository. The plan opens in an editor tab, and the terminal only asks `Approve <plan> and start the executor? [y/N]`. `y` or `yes` starts the executor. Any other answer leaves the plan in the worktree and does not run the executor. Resume asks again and opens the tab again. Set `AGENT_LOOP_CONFIRM_PLAN=false` or pass `--no-confirm-plan` to skip the question. `--confirm-plan` forces it. The tab is opened with `cursor` or `code` on `PATH`, or with the Cursor or VS Code app on this Mac. `AGENT_LOOP_EDITOR` names a different command.

After the executor finishes, the orchestrator tests only the repositories that contain a changed Go file. Each changed package is tested with `go test ./that/package`. A repository whose only change is the plan is skipped. `--test-cmd` or `AGENT_LOOP_TEST_CMD` replaces that selection, and still runs only in repositories with Go changes. A non-zero exit keeps the verdict at `changes_requested`.

Changed files must be named in the plan's Files to change section, or be the plan file itself. Any other path keeps the verdict at `changes_requested` until the plan lists it or the file is reverted. File contents are scanned for private keys and common token shapes. A hit is refused by path and rule name, and the secret value is not written to the log or the pull request.

The reviewer replies with JSON: `approve` or `changes_requested`, plus plan and code changes. A diff that implements the plan and does not contradict it is `approve`, and the run then opens the pull request. Invalid JSON is retried once. A diff larger than about 80 KB is reviewed in parts, and a single large file is split into windows of that file. Each later part is given the verdict and summary of the parts already reviewed. The round approves only when every part approves. A failed test, a secret, or a path outside the plan still overrides an `approve`.

A draft pull request is opened only after `approve`. The body has the title, description, expected behavior, tests performed, and the review verdict. Before each push, the terminal asks `Push <repo> (<branch>: <files>) and open a pull request? [y/N]`. Enter `y` or `yes` to push that repository. Any other answer leaves that branch local and skips its pull request. The question is repeated for every repository that has changes. Resume asks again for any repository that was not pushed. If the round limit is hit first, nothing is pushed and no question is asked. The worktree is removed after every changed repository has a pull request.

## Terminal log

Agent activity streams to stderr while the pull request URL stays on stdout. Each line is stamped with the time, the role, and the event:

- planner is cyan, executor is green, reviewer is magenta, and the orchestrator is blue
- `think` is the model reasoning, `text` is the reply, `tool` is each call with its status and a short argument and result preview
- `status`, `usage`, `summary`, and `prompt` (character count only) are included
- `round`, `verdict`, `git`, and `pr` are the orchestrator steps

Color follows the rules in Flags and environment.

## Resume

Run state is stored in `agent-loop/runs/<run-id>/state.json`.

```bash
npm run dev -- resume --run <run-id>
```

`AGENT_LOOP_RUN` is used when `--run` is omitted. `--run` overrides it.

Tool allowlists are applied again on resume.

## Roles

- Planner: `read`, `grep`, `glob`, `ls`, `edit`. It reads each repo, especially `docs/`, states the expected result or infers one, names the tests required after the build, and lists behavior other features rely on that the change can break. It may change only the plan file. Rules and the `write-plan` skill are in `agents/planner`.
- Executor: the model's normal tools, including shell, so it can run tests. It implements the plan without changing features outside it, reuses existing components, and runs `go test` only for the packages it changed. Prompts forbid git commit and push. If an agent still creates a commit, the orchestrator mixed-resets back to the previous `HEAD` and keeps the working tree. Rules and the `implement-plan` skill are in `agents/executor`.
- Reviewer: `read`, `grep`, `glob`, `ls`. It approves when the diff matches the plan. It requests changes when the diff misses the plan, contradicts it, or shows a figure that contradicts the plan. A large diff is reviewed in parts, and each later part receives the earlier summaries. Rules and the `review-part` skill are in `agents/reviewer`.

Each agent loads the target repo's project settings (`settingSources: ["project"]`), including `.cursor/rules`, and its own `agents/<role>` folder as an extra workspace root. The sandbox stays off so `go test` can reach the module cache and network.

Secret-looking paths (`.env`, `*.pem`, `*.key`, `credentials.json`, anything under `secrets/`) are not staged.

## Exit codes

- `0` — reviewer approved and the pull request URL is printed
- `1` — the run did not start (missing key, dirty tree, auth, config)
- `2` — a run failed, the issue was not in the pulled code, the plan was declined, the reviewer never returned valid JSON, or the round limit was reached
