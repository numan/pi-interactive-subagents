import { execFile, execFileSync, execSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const commandAvailability = new Map<string, boolean>();

function hasCommand(command: string): boolean {
  if (commandAvailability.has(command)) {
    return commandAvailability.get(command)!;
  }

  let available = false;
  if (process.platform === "win32") {
    try {
      execFileSync("where.exe", [command], { stdio: "ignore" });
      available = true;
    } catch {
      try {
        execSync(`command -v ${command}`, { stdio: "ignore" });
        available = true;
      } catch {
        available = false;
      }
    }
  } else {
    try {
      execSync(`command -v ${command}`, { stdio: "ignore" });
      available = true;
    } catch {
      available = false;
    }
  }

  commandAvailability.set(command, available);
  return available;
}

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  if (process.platform === "win32") return true;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the `rex` binary path.
 * Rex injects `REX_BIN_DIR` (which commonly contains spaces on macOS) into
 * spawned terminal blocks, so checking `REX_BIN_DIR` first works even in
 * non-interactive shells that did not source `~/.zshrc`.
 */
export function resolveRexBinary(
  env: NodeJS.ProcessEnv = process.env,
  hasPathCommand: (command: string) => boolean = hasCommand,
): string | null {
  const binDir = env.REX_BIN_DIR?.trim();
  if (binDir) {
    const candidate = join(binDir, process.platform === "win32" ? "rex.exe" : "rex");
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  if (hasPathCommand("rex")) {
    return "rex";
  }

  return null;
}

function requireRexBinary(): string {
  const bin = resolveRexBinary();
  if (!bin) {
    throw new Error("rex CLI not found (checked REX_BIN_DIR and PATH)");
  }
  return bin;
}

export function isRexAvailable(): boolean {
  return !!process.env.REX_BLOCK && resolveRexBinary() !== null;
}

function rexExec(args: string[]): string {
  return execFileSync(requireRexBinary(), args, { encoding: "utf8" });
}

async function rexExecAsync(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(requireRexBinary(), args, { encoding: "utf8" });
  return stdout;
}

function parseRexJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractRexCreatedBlockId(output: string, context: string): string {
  const parsed = parseRexJson(output) as { block_ids?: unknown } | null;
  const blockIds = parsed?.block_ids;
  const blockId = Array.isArray(blockIds) ? blockIds[0] : undefined;
  if (typeof blockId !== "string" || !blockId) {
    throw new Error(`Unexpected rex ${context} output: ${output.trim() || "(empty)"}`);
  }
  return blockId;
}

function extractRexWindowIdFromBlockInspect(output: string): string {
  const parsed = parseRexJson(output) as { block?: { window_id?: unknown } } | null;
  const windowId = parsed?.block?.window_id;
  if (typeof windowId !== "string" || !windowId) {
    throw new Error(`Unexpected rex block inspect output: ${output.trim() || "(empty)"}`);
  }
  return windowId;
}

function extractRexFocusedBlockId(output: string): string | null {
  const parsed = parseRexJson(output) as {
    active_window_id?: unknown;
    windows?: Array<{ window_id?: unknown; focused_block_id?: unknown }>;
  } | null;
  const activeWindowId = parsed?.active_window_id;
  if (typeof activeWindowId !== "string" || !Array.isArray(parsed?.windows)) {
    return null;
  }
  const activeWindow = parsed.windows.find((window) => window?.window_id === activeWindowId);
  return typeof activeWindow?.focused_block_id === "string" && activeWindow.focused_block_id
    ? activeWindow.focused_block_id
    : null;
}

function findBlockRectInLayout(
  node: unknown,
  blockId: string,
): { x: number; y: number; w: number; h: number } | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findBlockRectInLayout(item, blockId);
      if (found) return found;
    }
    return null;
  }

  const record = node as Record<string, unknown>;
  if (record.block_id === blockId && Array.isArray(record.rect) && record.rect.length === 4) {
    const [x, y, w, h] = record.rect;
    if (
      typeof x === "number" &&
      typeof y === "number" &&
      typeof w === "number" &&
      typeof h === "number"
    ) {
      return { x, y, w, h };
    }
  }

  for (const value of Object.values(record)) {
    if (value && typeof value === "object") {
      const found = findBlockRectInLayout(value, blockId);
      if (found) return found;
    }
  }
  return null;
}

function extractRexBlockRect(
  output: string,
  blockId: string,
): { x: number; y: number; w: number; h: number } | null {
  const parsed = parseRexJson(output);
  if (!parsed) return null;
  return findBlockRectInLayout(parsed, blockId);
}

function rexSplitDirection(
  direction: "left" | "right" | "up" | "down",
): "left" | "right" | "above" | "below" {
  if (direction === "up") return "above";
  if (direction === "down") return "below";
  return direction;
}

function tailCapturedLines(text: string, lines: number): string {
  const maxLines = Math.max(1, lines);
  const hasTrailingNewline = text.endsWith("\n");
  const normalized = hasTrailingNewline ? text.slice(0, -1) : text;
  const split = normalized.split("\n");
  if (split.length <= maxLines) return text;
  const tailed = split.slice(-maxLines).join("\n");
  return hasTrailingNewline ? `${tailed}\n` : tailed;
}

export interface RexProcessInfo {
  foregroundCommand: string | null;
  childExited: boolean;
  exitCode: number | null;
  error?: string;
}

function parseRexProcessInfo(output: string): RexProcessInfo | null {
  const parsed = parseRexJson(output) as {
    foreground?: { name?: unknown; argv0?: unknown } | null;
    last_exit?: { exit_code?: unknown; error?: unknown } | null;
  } | null;
  if (!parsed || typeof parsed !== "object") return null;

  const fg = parsed.foreground;
  const foregroundCommand =
    typeof fg?.name === "string" && fg.name.trim()
      ? fg.name.trim()
      : typeof fg?.argv0 === "string" && fg.argv0.trim()
        ? fg.argv0.trim()
        : null;

  const lastExit = parsed.last_exit;
  const childExited = lastExit !== null && typeof lastExit === "object";
  const exitCode = childExited && typeof lastExit.exit_code === "number" ? lastExit.exit_code : null;
  const error = childExited && typeof lastExit.error === "string" ? lastExit.error : undefined;

  return {
    foregroundCommand,
    childExited,
    exitCode,
    ...(error ? { error } : {}),
  };
}

function createRexIdleShellCheck(
  surface: string,
  run: (args: string[]) => string,
  isIdle: (command: string) => boolean,
): () => boolean {
  return () => {
    try {
      const info = parseRexProcessInfo(run(["block", "call", "-b", surface, "process"]));
      if (!info || info.childExited || !info.foregroundCommand) {
        return false;
      }
      return isIdle(info.foregroundCommand);
    } catch {
      // If the block is gone, allow resend to run and surface "surface-gone".
      return true;
    }
  };
}

/**
 * Belt-and-suspenders guard for `runLaunchVerifyLoop`: only resend the launch
 * script while the Rex block's foreground process is an idle shell.
 */
export function rexBlockIdleShellCheck(
  surface: string,
  isIdle: (command: string) => boolean,
): () => boolean {
  return createRexIdleShellCheck(surface, rexExec, isIdle);
}

async function checkRexBlockMissingWithRunner(
  surface: string,
  runAsync: (args: string[]) => Promise<string>,
): Promise<boolean> {
  try {
    await runAsync(["block", "inspect", surface, "--json"]);
    return false;
  } catch {
    // Distinguish a genuinely closed/deleted block from a transient server error:
    // if `rex block ls --json` succeeds, the server is reachable and the block is gone.
    try {
      await runAsync(["block", "ls", "--json"]);
      return true;
    } catch {
      return false;
    }
  }
}

export async function isRexBlockMissingAsync(surface: string): Promise<boolean> {
  return checkRexBlockMissingWithRunner(surface, rexExecAsync);
}

function getRexParentBlockId(): string {
  const blockId = process.env.REX_BLOCK;
  if (!blockId) {
    throw new Error("REX_BLOCK not set");
  }
  return blockId;
}

export function createRexSurface(name: string): string {
  // Create a new background window (tab) per subagent so parallel spawns each
  // get full width and focus stays on the parent pane.
  const output = rexExec([
    "window",
    "new",
    name,
    "-c",
    process.cwd(),
    "--focus=false",
    "--json",
  ]);
  const blockId = extractRexCreatedBlockId(output, "window new");
  try {
    rexExec(["block", "rename", blockId, name]);
  } catch {
    // Optional — block label is cosmetic.
  }
  return blockId;
}

export function createRexSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  const anchorBlockId = fromSurface ?? getRexParentBlockId();
  const output = rexExec([
    "split",
    "-b",
    anchorBlockId,
    "--split",
    rexSplitDirection(direction),
    "--label",
    name,
    "--focus=false",
    "-c",
    process.cwd(),
    "--json",
  ]);
  return extractRexCreatedBlockId(output, "split");
}

export function readRexScreen(surface: string, lines = 50): string {
  const raw = rexExec(["capture", "-b", surface, "--trim"]);
  return tailCapturedLines(raw, lines);
}

export async function readRexScreenAsync(surface: string, lines = 50): Promise<string> {
  const raw = await rexExecAsync(["capture", "-b", surface, "--trim"]);
  return tailCapturedLines(raw, lines);
}

export function sendRexCommand(surface: string, command: string): void {
  rexExec(["send", "-b", surface, "--", command]);
  rexExec(["send-key", "-b", surface, "enter"]);
}

export function sendRexEscape(surface: string): void {
  rexExec(["send", "-b", surface, "--", "\u001b"]);
}

export function closeRexSurface(surface: string): void {
  rexExec(["block", "close", surface]);
}

export function renameRexTab(title: string): void {
  const output = rexExec(["block", "inspect", "--json"]);
  const windowId = extractRexWindowIdFromBlockInspect(output);
  rexExec(["window", "rename", windowId, title]);
}

export function renameRexWorkspace(title: string): void {
  rexExec(["session", "rename", title]);
}

export function focusRexSurface(surface: string): void {
  rexExec(["focus", surface]);
}

export function getRexFocusedBlockId(): string | null {
  try {
    const output = rexExec(["window", "ls", "--json"]);
    return extractRexFocusedBlockId(output);
  } catch {
    return null;
  }
}

export function getRexBlockRect(
  surface: string,
): { x: number; y: number; w: number; h: number } | null {
  try {
    const output = rexExec(["window", "ls", "--json"]);
    return extractRexBlockRect(output, surface);
  } catch {
    return null;
  }
}

export function getRexProgramStatus(surface: string): Array<Record<string, unknown>> {
  const output = rexExec(["block", "call", "-b", surface, "program_status"]);
  const parsed = parseRexJson(output) as { records?: unknown } | null;
  return Array.isArray(parsed?.records) ? (parsed.records as Array<Record<string, unknown>>) : [];
}

export const __rexTest__ = {
  resolveRexBinary,
  parseRexJson,
  extractRexCreatedBlockId,
  extractRexWindowIdFromBlockInspect,
  extractRexFocusedBlockId,
  extractRexBlockRect,
  rexSplitDirection,
  tailCapturedLines,
  parseRexProcessInfo,
  createRexIdleShellCheck,
  checkRexBlockMissingWithRunner,
};
