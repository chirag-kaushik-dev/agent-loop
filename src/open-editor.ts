import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { RunFailure } from "./errors.js";

/** App-bundle CLIs used when `cursor` and `code` are not on PATH. */
export function editorAppBins(home = homedir()): string[] {
  return [
    "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
    `${home}/Applications/Cursor.app/Contents/Resources/app/bin/cursor`,
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
    `${home}/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code`,
  ];
}

/** `cursor`, then `code`, unless AGENT_LOOP_EDITOR names one command. */
export function editorCommands(envValue = process.env.AGENT_LOOP_EDITOR): string[] {
  const chosen = envValue?.trim();
  if (chosen) return [chosen];
  return ["cursor", "code"];
}

/** Shell names first, then an installed app CLI that exists on disk. */
export function editorLaunchCommands(
  envValue = process.env.AGENT_LOOP_EDITOR,
  bins = editorAppBins(),
  exists: (file: string) => boolean = existsSync,
): string[] {
  const chosen = envValue?.trim();
  if (chosen) return [chosen];
  return ["cursor", "code", ...bins.filter((file) => exists(file))];
}

/** Arguments that open a file at the first line in the current editor window. */
export function editorArgs(file: string): string[] {
  return ["-r", "-g", `${file}:1`];
}

/** Open the plan in an editor tab. Throws when no editor command succeeds. */
export async function openInEditor(
  file: string,
  run: (command: string, args: string[]) => Promise<boolean> = spawnEditor,
  commands: string[] = editorLaunchCommands(),
): Promise<void> {
  const args = editorArgs(file);
  for (const command of commands) {
    if (await run(command, args)) return;
  }
  throw new RunFailure(
    `could not open ${file} in an editor tab. Set AGENT_LOOP_EDITOR to the Cursor or VS Code shell command.`,
  );
}

function spawnEditor(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}
