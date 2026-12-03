/**
 * Program Status Protocol (OSC 7501) formatter and reporter.
 *
 * Emits `ESC ] 7501 ; <key>=<value>[:<key>=<value>]... ESC \` sequences so
 * terminals like Rex can surface native working / blocked / done / error badges
 * on subagent tabs and in session pickers.
 */

export type Osc7501State = "idle" | "working" | "done" | "blocked" | "error" | "clear";
export type Osc7501BlockedKind = "permission" | "question" | "auth";

export interface Osc7501Report {
  state: Osc7501State;
  id?: string;
  kind?: Osc7501BlockedKind;
  progress?: number;
  app?: string;
  title?: string;
  msg?: string;
}

export interface Osc7501Reporter {
  report(input: Omit<Osc7501Report, "app" | "title"> & { title?: string }): void;
  clear(): void;
  lastState(): Osc7501State | null;
}

const MAX_APP_LENGTH = 32;
const MAX_TITLE_UTF8_BYTES = 128;
const MAX_MSG_UTF8_BYTES = 512;
const MAX_SEQUENCE_BYTES = 4096;

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let result = "";
  let usedBytes = 0;
  for (const ch of value) {
    const bytes = Buffer.byteLength(ch, "utf8");
    if (usedBytes + bytes > maxBytes) break;
    result += ch;
    usedBytes += bytes;
  }
  return result.trimEnd();
}

function sanitizeSingleLineText(value: string | undefined, maxUtf8Bytes: number): string | undefined {
  if (!value) return undefined;
  // OSC 7501 forbids C0 (0x00-0x1F), DEL (0x7F), and C1 (0x80-0x9F) control chars.
  const cleaned = value
    .replace(/[\x00-\x1f\x7f\x80-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  const truncated = truncateUtf8(cleaned, maxUtf8Bytes);
  return truncated || undefined;
}

function sanitizeApp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[^A-Za-z0-9_.+-]/g, "").slice(0, MAX_APP_LENGTH);
  return cleaned || undefined;
}

function sanitizeId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const segments = value
    .split("/")
    .map((segment) => segment.replace(/[^A-Za-z0-9_.+-]/g, ""))
    .filter(Boolean)
    .slice(0, 8);
  if (segments.length === 0) return undefined;
  const joined = segments.join("/").slice(0, 128);
  return joined || undefined;
}

export function formatOsc7501(report: Osc7501Report): string {
  const parts: string[] = [`state=${report.state}`];
  const id = sanitizeId(report.id);
  if (id) parts.push(`id=${id}`);

  if (report.state === "clear") {
    return `\x1b]7501;${parts.join(":")}\x1b\\`;
  }

  if (report.state === "blocked" && report.kind) {
    parts.push(`kind=${report.kind}`);
  }

  if (
    (report.state === "working" || report.state === "blocked") &&
    typeof report.progress === "number" &&
    Number.isInteger(report.progress) &&
    report.progress >= 0 &&
    report.progress <= 100
  ) {
    parts.push(`progress=${report.progress}`);
  }

  const app = sanitizeApp(report.app);
  if (app) parts.push(`app=${app}`);

  const title = sanitizeSingleLineText(report.title, MAX_TITLE_UTF8_BYTES);
  if (title) {
    parts.push(`title=${Buffer.from(title, "utf8").toString("base64")}`);
  }

  const msg = sanitizeSingleLineText(report.msg, MAX_MSG_UTF8_BYTES);
  if (msg) {
    parts.push(`msg=${Buffer.from(msg, "utf8").toString("base64")}`);
  }

  const sequence = `\x1b]7501;${parts.join(":")}\x1b\\`;
  if (Buffer.byteLength(sequence, "utf8") <= MAX_SEQUENCE_BYTES) {
    return sequence;
  }

  // Fallback without msg if an unusually large combination somehow exceeded 4096 bytes.
  const withoutMsg = parts.filter((part) => !part.startsWith("msg="));
  return `\x1b]7501;${withoutMsg.join(":")}\x1b\\`;
}

/**
 * Only emit OSC 7501 when writing to an interactive TTY (never in `--mode rpc`
 * or piped stdout), and either running inside Rex or explicitly opted in.
 */
export function shouldEmitOsc7501(
  env: NodeJS.ProcessEnv = process.env,
  stream: { isTTY?: boolean } = process.stdout,
): boolean {
  if (!stream?.isTTY) return false;
  if (env.PI_SUBAGENT_OSC_STATUS === "0") return false;
  if (env.PI_SUBAGENT_OSC_STATUS === "1") return true;
  return Boolean(env.REX_BLOCK);
}

export function createOsc7501Reporter(options?: {
  enabled?: boolean;
  app?: string;
  title?: string;
  write?: (sequence: string) => void;
}): Osc7501Reporter {
  const enabled = options?.enabled ?? shouldEmitOsc7501();
  const app = options?.app ?? "pi";
  const defaultTitle = options?.title;
  const write =
    options?.write ??
    ((sequence: string) => {
      process.stdout.write(sequence);
    });

  let lastPayload: string | null = null;
  let currentState: Osc7501State | null = null;

  function emit(sequence: string, state: Osc7501State): void {
    if (!enabled) return;
    if (sequence === lastPayload) return;
    lastPayload = sequence;
    currentState = state;
    try {
      write(sequence);
    } catch {
      // Best-effort — never crash a subagent over terminal status output.
    }
  }

  return {
    report(input) {
      const sequence = formatOsc7501({
        ...input,
        app,
        title: input.title ?? defaultTitle,
      });
      emit(sequence, input.state);
    },
    clear() {
      emit(formatOsc7501({ state: "clear" }), "clear");
    },
    lastState() {
      return currentState;
    },
  };
}
