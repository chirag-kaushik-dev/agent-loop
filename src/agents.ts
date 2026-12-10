import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, CursorAgentError, type SDKAgent } from "@cursor/sdk";
import { RunFailure, StartupError } from "./errors.js";
import type { Monitor } from "./monitor.js";
import type { AgentCreateOptions, AgentFactory, AgentHandle, AgentRole, RunOutcome } from "./types.js";

const PLANNER_TOOLS = ["read", "grep", "glob", "ls", "edit"] as const;
const REVIEWER_TOOLS = ["read", "grep", "glob", "ls"] as const;
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROLE_ROOT = path.join(PACKAGE_ROOT, "agents");
const PLANS_DIR = path.join(PACKAGE_ROOT, "plans");

export function createSdkAgentFactory(apiKey: string, monitor: Monitor): AgentFactory {
  return {
    create(role, options) {
      return openNew(role, options, apiKey, monitor);
    },
    resume(role, agentId, options) {
      return openExisting(role, agentId, options, apiKey, monitor);
    },
  };
}

async function openNew(
  role: AgentRole,
  options: AgentCreateOptions,
  apiKey: string,
  monitor: Monitor,
): Promise<AgentHandle> {
  try {
    const agent = await Agent.create({
      apiKey,
      name: role,
      model: { id: options.model },
      mode: "agent",
      ...toolOptions(role),
      local: localWorkspace(options.repos, role),
    });
    return wrap(agent, role, monitor);
  } catch (err) {
    throw asStartup(err, `failed to create ${role}`);
  }
}

async function openExisting(
  role: AgentRole,
  agentId: string,
  options: AgentCreateOptions,
  apiKey: string,
  monitor: Monitor,
): Promise<AgentHandle> {
  try {
    const agent = await Agent.resume(agentId, {
      apiKey,
      model: { id: options.model },
      ...toolOptions(role),
      local: localWorkspace(options.repos, role),
    });
    return wrap(agent, role, monitor);
  } catch (err) {
    throw asStartup(err, `failed to resume ${role} ${agentId}`);
  }
}

/** The worktree stays the cwd. The role folder is an extra root so only that agent loads its rules and skills. */
export function workspaceDirs(
  repos: string[],
  role: AgentRole,
  roleRoot = ROLE_ROOT,
  plansDir = PLANS_DIR,
): { cwd: string; dirs?: string[] } {
  const [cwd, ...rest] = repos;
  if (!cwd) throw new StartupError("no repository selected");
  const dirs = [...rest, path.join(roleRoot, role), plansDir];
  return { cwd, dirs };
}

function localWorkspace(
  repos: string[],
  role: AgentRole,
): { cwd: string; dirs?: string[]; settingSources: ["project"] } {
  return { ...workspaceDirs(repos, role), settingSources: ["project"] };
}

function toolOptions(role: AgentRole): { tools?: string[] } {
  if (role === "planner") return { tools: [...PLANNER_TOOLS] };
  if (role === "reviewer") return { tools: [...REVIEWER_TOOLS] };
  return {};
}

function wrap(agent: SDKAgent, role: AgentRole, monitor: Monitor): AgentHandle {
  return {
    agentId: agent.agentId,
    async send(prompt: string): Promise<RunOutcome> {
      let run: Awaited<ReturnType<SDKAgent["send"]>>;
      try {
        run = await agent.send(prompt);
      } catch (err) {
        throw asStartup(err, "failed to send");
      }
      monitor.note(role, "run", `agent ${agent.agentId} run ${run.id}`);
      try {
        for await (const event of run.stream()) {
          monitor.sdk(role, event);
        }
      } catch (err) {
        await run.wait().catch(() => undefined);
        throw asRunError(err, run.id);
      }
      let result: Awaited<ReturnType<typeof run.wait>>;
      try {
        result = await run.wait();
      } catch (err) {
        throw asRunError(err, run.id);
      }
      if (result.status === "error") {
        monitor.note(role, "error", `run failed: ${run.id}${result.error?.message ? ` ${result.error.message}` : ""}`, "31");
        throw new RunFailure(`run failed: ${run.id}`);
      }
      if (result.status !== "finished") {
        monitor.note(role, "status", `run ${run.id} ended with status ${result.status}`, "33");
        throw new RunFailure(`run ${run.id} ended with status ${result.status}`);
      }
      monitor.note(role, "status", `run ${run.id} finished`, "32");
      return { id: run.id, status: "finished", result: result.result ?? "" };
    },
    async dispose() {
      await agent[Symbol.asyncDispose]();
    },
  };
}

function asStartup(err: unknown, prefix: string): StartupError {
  if (err instanceof StartupError) return err;
  if (err instanceof CursorAgentError) {
    return new StartupError(`${prefix}: ${err.message}, retryable=${err.isRetryable}`, err.isRetryable);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new StartupError(`${prefix}: ${message}`);
}

function asRunError(err: unknown, runId: string): Error {
  if (err instanceof StartupError || err instanceof RunFailure) return err;
  if (err instanceof CursorAgentError) {
    return new StartupError(`run ${runId} failed to start: ${err.message}, retryable=${err.isRetryable}`, err.isRetryable);
  }
  return new RunFailure(`run ${runId} failed: ${err instanceof Error ? err.message : String(err)}`);
}

