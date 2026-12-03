import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { visibleWidth } from "@mariozechner/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

import {
  getLeafId,
  getForkSourceEntryId,
  getNewEntries,
  findLastAssistantMessage,
  appendBranchSummary,
  copySessionFile,
  mergeNewEntries,
  seedSubagentSessionFile,
} from "../pi-extension/subagents/session.ts";

import {
  shellEscape,
  isCmuxAvailable,
  isWezTermAvailable,
  buildLaunchScript,
  launchMarkerPath,
  runLaunchVerifyLoop,
  isIdleShellCommand,
  DEFAULT_LAUNCH_VERIFY_SCHEDULE_MS,
  type LaunchVerifyResult,
  parseCmuxFocusedSnapshot,
  parseCmuxFocusedSnapshotFromJson,
  parseCmuxJson,
  parseCmuxPaneRefForSurface,
  parseCmuxPaneRefForSurfaceFromJson,
  canSplitZellijPane,
  predictZellijSplitDirection,
  selectZellijPlacement,
  selectZellijStackPlacement,
  __muxTest__,
} from "../pi-extension/subagents/cmux.ts";
import { isHerdrAvailable, __herdrTest__ } from "../pi-extension/subagents/herdr.ts";
import { isRexAvailable, __rexTest__ } from "../pi-extension/subagents/rex.ts";
import {
  formatOsc7501,
  shouldEmitOsc7501,
  createOsc7501Reporter,
} from "../pi-extension/subagents/osc7501.ts";
import {
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatStatusLine,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
  parseStatusConfig,
} from "../pi-extension/subagents/status.ts";
import {
  createSubagentActivityRecorder,
  getSubagentActivityFile,
  readSubagentActivityFile,
} from "../pi-extension/subagents/activity.ts";
import subagentDoneExtension, {
  shouldMarkUserTookOver,
  shouldAutoExitOnAgentEnd,
  findLatestAssistantError,
  __subagentDoneTest__,
} from "../pi-extension/subagents/subagent-done.ts";
import { __pollForExitTest__ } from "../pi-extension/subagents/cmux.ts";
import { formatCallerPingResumeGuidance } from "../pi-extension/subagents/lifecycle-guidance.ts";

// --- Helpers ---

function createTestDir(): string {
  return mkdtempSync(join(tmpdir(), "subagents-test-"));
}

function createSessionFile(dir: string, entries: object[]): string {
  const file = join(dir, "test-session.jsonl");
  const content = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(file, content);
  return file;
}

function withTempDir(run: (dir: string) => void) {
  const dir = createTestDir();
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createMockExtensionApi() {
  const registeredTools: Array<any> = [];
  const registeredCommands: Array<any> = [];
  const registeredMessageRenderers: Array<any> = [];
  const registeredEvents = new Map<string, Array<any>>();
  const sentUserMessages: string[] = [];
  const sentMessages: Array<any> = [];
  return {
    registeredTools,
    registeredCommands,
    registeredMessageRenderers,
    registeredEvents,
    sentUserMessages,
    sentMessages,
    api: {
      on(event: string, handler: any) {
        registeredEvents.set(event, [...(registeredEvents.get(event) ?? []), handler]);
      },
      registerTool(tool: any) {
        registeredTools.push(tool);
      },
      registerCommand(name: string, command: any) {
        registeredCommands.push({ name, ...command });
      },
      registerMessageRenderer(name: string, renderer: any) {
        registeredMessageRenderers.push({ name, renderer });
      },
      registerShortcut() {},
      sendUserMessage(message: string) {
        sentUserMessages.push(message);
      },
      sendMessage(message: any, options?: any) {
        sentMessages.push({ message, options });
      },
      getAllTools() {
        return [];
      },
      appendEntry() {},
    } as any,
  };
}

function restoreEnvVar(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

function withMockedNow<T>(now: number, fn: () => T): T {
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    return fn();
  } finally {
    Date.now = originalNow;
  }
}

function writeAgentFile(
  agentsDir: string,
  name: string,
  frontmatter: string,
  body = "You are a test agent.",
) {
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`);
}

async function withIsolatedAgentEnv(
  fn: (paths: {
    projectDir: string;
    projectAgentsDir: string;
    globalDir: string;
    globalAgentsDir: string;
  }) => Promise<void> | void,
) {
  const root = createTestDir();
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const projectDir = join(root, "project");
  const projectAgentsDir = join(projectDir, ".pi", "agents");
  const globalDir = join(root, "global");
  const globalAgentsDir = join(globalDir, "agents");

  mkdirSync(projectAgentsDir, { recursive: true });
  mkdirSync(globalAgentsDir, { recursive: true });
  process.chdir(projectDir);
  process.env.PI_CODING_AGENT_DIR = globalDir;

  try {
    await fn({ projectDir, projectAgentsDir, globalDir, globalAgentsDir });
  } finally {
    process.chdir(previousCwd);
    restoreEnvVar("PI_CODING_AGENT_DIR", previousAgentDir);
    rmSync(root, { recursive: true, force: true });
  }
}
const SESSION_HEADER = { type: "session", id: "sess-001", version: 3 };
const MODEL_CHANGE = { type: "model_change", id: "mc-001", parentId: null };
const USER_MSG = {
  type: "message",
  id: "user-001",
  parentId: "mc-001",
  message: {
    role: "user",
    content: [{ type: "text", text: "Hello, plan something" }],
  },
};
const ASSISTANT_MSG = {
  type: "message",
  id: "asst-001",
  parentId: "user-001",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Here is my plan..." }],
  },
};
const ASSISTANT_MSG_2 = {
  type: "message",
  id: "asst-002",
  parentId: "asst-001",
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Let me think..." },
      { type: "text", text: "Updated plan with details." },
    ],
  },
};
const TOOL_RESULT = {
  type: "message",
  id: "tool-001",
  parentId: "asst-001",
  message: {
    role: "toolResult",
    toolCallId: "tc-001",
    toolName: "bash",
    content: [{ type: "text", text: "output here" }],
  },
};

// --- Tests ---

describe("session.ts", () => {
  let dir: string;

  before(() => {
    dir = createTestDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("getLeafId", () => {
    it("returns last entry id", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      assert.equal(getLeafId(file), "asst-001");
    });

    it("returns null for empty file", () => {
      const file = join(dir, "empty.jsonl");
      writeFileSync(file, "");
      assert.equal(getLeafId(file), null);
    });
  });

  describe("getForkSourceEntryId", () => {
    it("returns the active leaf before the triggering user message", () => {
      const triggeringUser = {
        ...USER_MSG,
        id: "user-iterate",
        parentId: ASSISTANT_MSG.id,
      };
      const toolCallingAssistant = {
        ...ASSISTANT_MSG,
        id: "asst-iterate",
        parentId: triggeringUser.id,
      };

      assert.equal(
        getForkSourceEntryId([
          MODEL_CHANGE,
          USER_MSG,
          ASSISTANT_MSG,
          triggeringUser,
          toolCallingAssistant,
        ]),
        ASSISTANT_MSG.id,
      );
    });

    it("uses an explicit direct-command leaf instead of removing the latest real turn", () => {
      const testApi = (subagentsModule as any).__test__;
      const branch = [MODEL_CHANGE, USER_MSG, ASSISTANT_MSG];

      assert.equal(
        testApi.resolveForkFromEntryId(branch, ASSISTANT_MSG.id),
        ASSISTANT_MSG.id,
      );
      assert.equal(testApi.resolveForkFromEntryId(branch), MODEL_CHANGE.id);
    });
  });

  describe("getNewEntries", () => {
    it("returns entries after a given line", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 2);
      assert.equal(entries[0].id, "user-001");
      assert.equal(entries[1].id, "asst-001");
    });

    it("returns empty array when no new entries", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 0);
    });
  });

  describe("findLastAssistantMessage", () => {
    it("finds last assistant text", () => {
      const entries = [USER_MSG, ASSISTANT_MSG, ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips thinking blocks, gets text only", () => {
      const entries = [ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips tool results", () => {
      const entries = [ASSISTANT_MSG, TOOL_RESULT] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Here is my plan...");
    });

    it("uses a successful completion-tool handoff instead of earlier commentary", () => {
      const completion = {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "subagent_done",
          content: [{ type: "text", text: "Shutting down subagent session." }],
          details: { summary: "Delivered the plan and validation evidence." },
          isError: false,
        },
      };
      assert.equal(
        findLastAssistantMessage([ASSISTANT_MSG, completion] as any[]),
        "Delivered the plan and validation evidence.",
      );
      assert.equal(
        findLastAssistantMessage([ASSISTANT_MSG, {
          ...completion, message: { ...completion.message, isError: true },
        }] as any[]),
        "Here is my plan...",
      );
    });

    it("returns null when no assistant messages", () => {
      const entries = [USER_MSG] as any[];
      assert.equal(findLastAssistantMessage(entries), null);
    });

    it("returns null for empty array", () => {
      assert.equal(findLastAssistantMessage([]), null);
    });

    it("skips empty assistant messages and returns real content above", () => {
      const realMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Real summary content." }],
        },
      };
      const emptyMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
        },
      };
      const entries = [realMsg, emptyMsg] as any[];
      assert.equal(findLastAssistantMessage(entries), "Real summary content.");
    });

    it("surfaces errorMessage when last assistant ended with stopReason=error and no text", () => {
      // Reproduces the overload-exhaustion case: an earlier turn looked
      // normal, then the provider went 529 and auto-retry gave up. Without
      // the errorMessage fallback we'd return the stale earlier summary and
      // the orchestrator would believe the subagent completed.
      const earlierGood = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Investigating the bug..." }],
        },
      };
      const overloadError = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "Anthropic 529 Overloaded after 3 retries",
        },
      };
      const entries = [earlierGood, overloadError] as any[];
      assert.equal(
        findLastAssistantMessage(entries),
        "Subagent error: Anthropic 529 Overloaded after 3 retries",
      );
    });

    it("prefers text content even when an error stopReason is set", () => {
      // If the model produced text before the error (rare but possible), we
      // prefer the actual content over the synthetic error fallback.
      const msg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Here is partial output." }],
          stopReason: "error",
          errorMessage: "stream interrupted",
        },
      };
      assert.equal(findLastAssistantMessage([msg] as any[]), "Here is partial output.");
    });

    it("does not invent a summary for a stop=error message with no errorMessage", () => {
      const msg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
        },
      };
      assert.equal(findLastAssistantMessage([msg] as any[]), null);
    });
  });

  describe("appendBranchSummary", () => {
    it("appends valid branch_summary entry", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
      const id = appendBranchSummary(file, "user-001", "asst-001", "The plan was created.");

      assert.ok(id, "should return an id");
      assert.equal(typeof id, "string");

      // Read back and verify
      const lines = readFileSync(file, "utf8").trim().split("\n");
      assert.equal(lines.length, 4); // 3 original + 1 summary

      const summary = JSON.parse(lines[3]);
      assert.equal(summary.type, "branch_summary");
      assert.equal(summary.id, id);
      assert.equal(summary.parentId, "user-001");
      assert.equal(summary.fromId, "asst-001");
      assert.equal(summary.summary, "The plan was created.");
      assert.ok(summary.timestamp);
    });

    it("uses branchPointId as fromId fallback", () => {
      const file = createSessionFile(dir, [SESSION_HEADER]);
      appendBranchSummary(file, "branch-pt", null, "summary");

      const lines = readFileSync(file, "utf8").trim().split("\n");
      const summary = JSON.parse(lines[1]);
      assert.equal(summary.fromId, "branch-pt");
    });
  });

  describe("copySessionFile", () => {
    it("creates a copy with different path", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG]);
      const copyDir = join(dir, "copies");
      mkdirSync(copyDir, { recursive: true });
      const copy = copySessionFile(file, copyDir);

      assert.notEqual(copy, file);
      assert.ok(copy.endsWith(".jsonl"));
      assert.equal(readFileSync(copy, "utf8"), readFileSync(file, "utf8"));
    });
  });

  describe("seedSubagentSessionFile", () => {
    it("creates a lineage-only child session with parent linkage and no copied turns", () => {
      const parentFile = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const childFile = join(dir, "lineage-child.jsonl");

      seedSubagentSessionFile({
        mode: "lineage-only",
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/child-cwd",
      });

      const lines = readFileSync(childFile, "utf8").trim().split("\n");
      assert.equal(lines.length, 1);

      const header = JSON.parse(lines[0]);
      assert.equal(header.type, "session");
      assert.equal(header.parentSession, parentFile);
      assert.equal(header.cwd, "/tmp/child-cwd");
    });

    it("creates a forked child session with copied context before the triggering user turn", () => {
      const parentFile = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const childFile = join(dir, "fork-child.jsonl");

      seedSubagentSessionFile({
        mode: "fork",
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/fork-child-cwd",
      });

      const entries = readFileSync(childFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(entries.length, 2);
      assert.equal(entries[0].type, "session");
      assert.equal(entries[0].parentSession, parentFile);
      assert.equal(entries[0].cwd, "/tmp/fork-child-cwd");
      assert.equal(entries[1].type, "model_change");
      assert.equal(entries.some((entry) => entry.type === "session" && entry.parentSession !== parentFile), false);
      assert.equal(entries.some((entry) => entry.type === "message"), false);
    });

    it("creates a direct-command fork from an unflushed in-memory branch", () => {
      const parentFile = join(dir, "not-yet-persisted-parent.jsonl");
      const childFile = join(dir, "unflushed-parent-child.jsonl");

      seedSubagentSessionFile({
        mode: "fork",
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/fork-child-cwd",
        forkFromEntryId: ASSISTANT_MSG.id,
        parentBranch: [MODEL_CHANGE, USER_MSG, ASSISTANT_MSG],
      });

      const entries = readFileSync(childFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        entries.slice(1).map((entry) => entry.id),
        [MODEL_CHANGE.id, USER_MSG.id, ASSISTANT_MSG.id],
      );
      assert.equal(entries[0].parentSession, parentFile);
    });

    it("forks from the selected branch point instead of the latest physical session entry", () => {
      const abandonedUser = {
        ...USER_MSG,
        id: "user-abandoned",
        parentId: ASSISTANT_MSG.id,
      };
      const abandonedAssistant = {
        ...ASSISTANT_MSG,
        id: "asst-abandoned",
        parentId: abandonedUser.id,
      };
      const triggeringUser = {
        ...USER_MSG,
        id: "user-iterate",
        parentId: ASSISTANT_MSG.id,
      };
      const toolCallingAssistant = {
        ...ASSISTANT_MSG,
        id: "asst-iterate",
        parentId: triggeringUser.id,
      };
      const parentFile = createSessionFile(dir, [
        SESSION_HEADER,
        MODEL_CHANGE,
        USER_MSG,
        ASSISTANT_MSG,
        abandonedUser,
        abandonedAssistant,
        triggeringUser,
        toolCallingAssistant,
      ]);
      const childFile = join(dir, "selected-branch-child.jsonl");

      seedSubagentSessionFile({
        mode: "fork",
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/fork-child-cwd",
        forkFromEntryId: ASSISTANT_MSG.id,
      });

      const entries = readFileSync(childFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        entries.slice(1).map((entry) => entry.id),
        [MODEL_CHANGE.id, USER_MSG.id, ASSISTANT_MSG.id],
      );
    });
  });

  describe("mergeNewEntries", () => {
    it("appends new entries from source to target", () => {
      // Source starts with same base (2 entries), then has 1 new entry
      const sourceFile = join(dir, "merge-source.jsonl");
      const targetFile = join(dir, "merge-target.jsonl");
      writeFileSync(
        sourceFile,
        [SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      writeFileSync(
        targetFile,
        [SESSION_HEADER, USER_MSG].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );

      // Merge entries after line 2 (the shared base)
      const merged = mergeNewEntries(sourceFile, targetFile, 2);
      assert.equal(merged.length, 1);
      assert.equal(merged[0].id, "asst-001");

      // Target should now have 3 entries
      const targetLines = readFileSync(targetFile, "utf8").trim().split("\n");
      assert.equal(targetLines.length, 3);
    });
  });
});

describe("status.ts", () => {
  it("parses strict config objects", () => {
    const disabled = parseStatusConfig({ status: { enabled: false } });

    assert.deepEqual(disabled, {
      enabled: false,
      lineLimit: 4,
    });
  });

  it("loads a valid config file", () => {
    const examplePath = fileURLToPath(new URL("../config.json.example", import.meta.url));
    const config = loadStatusConfig(examplePath);

    assert.deepEqual(config, {
      enabled: true,
      lineLimit: 4,
    });
  });

  it("loads the shared example when local config is absent", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      const config = loadStatusConfig(join(dir, "config.json"), examplePath);

      assert.deepEqual(config, {
        enabled: true,
        lineLimit: 4,
      });
    });
  });

  it("fails fast for invalid config shapes", () => {
    assert.throws(
      () => parseStatusConfig({ status: { enabled: "false" } }),
      /status\.enabled must be a boolean/,
    );
    assert.throws(
      () => parseStatusConfig({ status: { enabled: true, defaultCadenceSeconds: 60 } }),
      /status has unsupported key\(s\): defaultCadenceSeconds/,
    );
  });

  it("reports when neither local nor shared config exists", () => {
    withTempDir((dir) => {
      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), join(dir, "config.json.example")),
        /Missing subagent status config\. Expected .*config\.json.*or.*config\.json\.example/,
      );
    });
  });

  it("reports invalid JSON from the shared example path", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(examplePath, "{\n");

      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), examplePath),
        /Invalid JSON in subagent config .*config\.json\.example/,
      );
    });
  });

  it("fails on invalid local config instead of falling back to the shared example", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const examplePath = join(dir, "config.json.example");
      writeFileSync(configPath, "{\n");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      assert.throws(
        () => loadStatusConfig(configPath, examplePath),
        /Invalid JSON in subagent config .*config\.json/,
      );
    });
  });

  it("keeps a missing snapshot as starting until the fixed watchdog threshold", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    assert.equal(classifyStatus(state, 60_999).kind, "starting");
    const stalled = classifyStatus(state, 61_000);
    assert.equal(stalled.kind, "stalled");
    assert.equal(stalled.statusLabel, null);
  });

  it("classifies active snapshots without aging into stalled", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
      latestEvent: "tool_execution_start",
    }, 5_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.activityLabel, "bash");
    assert.equal(snapshot.activeDurationText, "3m");
  });

  it("classifies waiting snapshots as healthy idle without becoming stalled", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.waitingDurationText, "3m");
  });

  it("uses elapsed-only fallback for claude-backed subagents", () => {
    const state = createStatusState({ source: "claude", startTimeMs: 0 });
    const snapshot = classifyStatus(state, 125_000);

    assert.equal(snapshot.kind, "running");
    assert.equal(snapshot.elapsedText, "2m");
  });

  it("detects stalled transitions and recovery", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    let advanced = advanceStatusState(state, 95_000);
    assert.equal(advanced.transition, "stalled");
    assert.equal(advanced.snapshot.kind, "stalled");

    state = observeStatus(advanced.nextState, {
      snapshot: "present",
      updatedAt: 96_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 96_000,
      latestEvent: "agent_end",
    }, 96_000);
    advanced = advanceStatusState(state, 97_000);
    assert.equal(advanced.transition, "recovered");
    assert.equal(advanced.snapshot.kind, "waiting");
  });

  it("keeps the last healthy kind during transient snapshot loss", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 5_000,
    }, 5_000);
    state = advanceStatusState(state, 6_000).nextState;
    state = observeStatus(state, { snapshot: "missing" }, 10_000);

    const snapshot = classifyStatus(state, 20_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("forces an active state to waiting after interrupt", () => {
    const now = 20_000;
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);

    assert.equal(classifyStatus(state, now).kind, "active");

    const forced = forceStatusAfterInterrupt(state, now);
    const snapshot = classifyStatus(forced, now);

    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");
    assert.equal(snapshot.waitingDurationText, "0s");
    assert.equal(forced.activeNow, false);
  });

  it("orders same-millisecond snapshots by sequence", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 10_000,
      activityLabel: "bash",
    }, 10_000);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 3,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_001);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.latestEvent, "agent_end");
  });

  it("recovers from a transient snapshot read failure with the same valid snapshot", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = observeStatus(state, { snapshot: "missing" }, 10_000);
    assert.equal(classifyStatus(state, 10_000).statusLabel, null);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 11_000);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("ignores stale and exact old snapshots after interrupt and accepts newer snapshots", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = forceStatusAfterInterrupt(state, 20_000);

    const stale = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 21_000);
    let snapshot = classifyStatus(stale, 21_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const sameTimestamp = observeStatus(stale, {
      snapshot: "present",
      updatedAt: 20_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 20_000,
      activityLabel: "bash",
    }, 22_000);
    snapshot = classifyStatus(sameTimestamp, 22_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const resumed = observeStatus(sameTimestamp, {
      snapshot: "present",
      sequence: 2,
      updatedAt: 25_000,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 25_000,
      activityLabel: "streaming",
    }, 25_000);
    snapshot = classifyStatus(resumed, 25_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(resumed.activeScope, "streaming");
  });

  it("normalizes and truncates long newline-heavy names", () => {
    const longName = `Worker\n\n${"very-long-name-".repeat(12)}`;
    const stalledState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      { snapshot: "missing" },
      1_000,
    );
    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 299_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 299_000,
        activityLabel: "write",
      },
      299_000,
    );
    const line = formatStatusLine(longName, classifyStatus(stalledState, 240_000));
    const recovered = formatTransitionLine(longName, classifyStatus(activeState, 300_000), "recovered");

    assert.doesNotMatch(line, /\n/);
    assert.doesNotMatch(recovered, /\n/);
    assert.ok(line.length <= 120, `expected bounded line length, got ${line.length}`);
    assert.ok(recovered.length <= 120, `expected bounded line length, got ${recovered.length}`);
  });

  it("caps visible status lines and reports overflow consistently", () => {
    const waitingState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      { snapshot: "present", updatedAt: 180_000, sequence: 1, phase: "waiting", waitingSince: 180_000 },
      180_000,
    );
    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 419_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 419_000,
        activityLabel: "bash",
      },
      419_000,
    );
    const waitingLine = formatStatusLine("Worker", classifyStatus(waitingState, 300_000));
    const recoveredLine = formatTransitionLine("Worker", classifyStatus(activeState, 420_000), "recovered");
    const lines = [waitingLine, recoveredLine, "Scout running 2m.", "Reviewer running 4m.", "Planner running 6m."];
    const capped = capStatusLines(lines, 3);
    const aggregate = formatStatusAggregate(lines, 3);

    assert.equal(waitingLine, "Worker running 5m, waiting 2m.");
    assert.equal(recoveredLine, "Worker running 7m, recovered; active (bash 1s).");
    assert.deepEqual(capped.visibleLines, [waitingLine, recoveredLine, "Scout running 2m."]);
    assert.equal(capped.overflow, 2);
    assert.match(aggregate, /^Subagent status:/);
    assert.match(aggregate, /\+2 more running\./);
    assert.doesNotMatch(aggregate, /\/tmp|\.jsonl/);
  });
});

describe("subagent discovery", () => {
  const testApi = (subagentsModule as any).__test__;

  it("loads session-mode from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "lineage-mode-test-agent",
        [
          "name: lineage-mode-test-agent",
          "model: anthropic/test-lineage",
          "session-mode: lineage-only",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("lineage-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, "lineage-only");
    });
  });

  it("loads explicit interactive flag from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-true-test-agent",
        [
          "name: interactive-true-test-agent",
          "model: anthropic/test-interactive-true",
          "interactive: true",
        ].join("\n"),
      );
      writeAgentFile(
        projectAgentsDir,
        "interactive-false-test-agent",
        [
          "name: interactive-false-test-agent",
          "model: anthropic/test-interactive-false",
          "interactive: false",
        ].join("\n"),
      );

      const loadedTrue = testApi.loadAgentDefaults("interactive-true-test-agent");
      assert.equal(loadedTrue?.interactive, true);

      const loadedFalse = testApi.loadAgentDefaults("interactive-false-test-agent");
      assert.equal(loadedFalse?.interactive, false);
    });
  });

  it("leaves interactive undefined when not set in frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-unset-test-agent",
        [
          "name: interactive-unset-test-agent",
          "model: anthropic/test-interactive-unset",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("interactive-unset-test-agent");
      assert.equal(loaded?.interactive, undefined);
    });
  });

  it("resolveEffectiveInteractive defaults to the inverse of auto-exit", () => {
    // Autonomous agents (auto-exit: true) are NOT interactive — parent gets stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, { autoExit: true }),
      false,
    );
    // Agents without auto-exit ARE interactive — parent does not receive status transition pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, { autoExit: false }),
      true,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, {}),
      true,
    );
    // Bare spawn with no agent defs (e.g. /iterate fork) is interactive by default.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, null),
      true,
    );
  });

  it("resolveEffectiveInteractive honors explicit frontmatter over the auto-exit default", () => {
    // Autonomous agent that still wants to be treated as interactive.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T" },
        { autoExit: true, interactive: true },
      ),
      true,
    );
    // Non-auto-exit agent that opts back into stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T" },
        { interactive: false },
      ),
      false,
    );
  });

  it("resolveEffectiveInteractive honors the explicit tool parameter over all else", () => {
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T", interactive: false },
        { autoExit: false, interactive: true },
      ),
      false,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T", interactive: true },
        { autoExit: true, interactive: false },
      ),
      true,
    );
  });

  it("bundled scout/worker/reviewer agents resolve as non-interactive; planner resolves as interactive", () => {
    for (const name of ["scout", "worker", "reviewer"]) {
      const defs = testApi.loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(
        testApi.resolveEffectiveInteractive({ name, task: "" }, defs),
        false,
        `${name} should resolve as non-interactive (autonomous)`,
      );
    }

    const planner = testApi.loadAgentDefaults("planner");
    assert.ok(planner, "expected bundled planner to be discoverable");
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "planner", task: "" }, planner),
      true,
      "planner should resolve as interactive (no auto-exit)",
    );
  });

  it("ignores invalid session-mode values", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "invalid-mode-test-agent",
        [
          "name: invalid-mode-test-agent",
          "model: anthropic/test-invalid",
          "session-mode: sideways",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("invalid-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, undefined);
    });
  });

  it("resolves session mode with fork override precedence", () => {
    assert.equal(testApi.resolveEffectiveSessionMode({ name: "A", task: "T" }, null), "standalone");
    assert.equal(
      testApi.resolveEffectiveSessionMode({ name: "A", task: "T" }, { sessionMode: "lineage-only" }),
      "lineage-only",
    );
    assert.equal(
      testApi.resolveEffectiveSessionMode(
        { name: "A", task: "T", fork: true },
        { sessionMode: "lineage-only" },
      ),
      "fork",
    );
  });

  it("resolves launch behavior for standalone, lineage-only, and fork modes", () => {
    assert.deepEqual(testApi.resolveLaunchBehavior({ name: "A", task: "T" }, null), {
      sessionMode: "standalone",
      seededSessionMode: null,
      inheritsConversationContext: false,
      taskDelivery: "artifact",
    });
    assert.deepEqual(
      testApi.resolveLaunchBehavior({ name: "A", task: "T" }, { sessionMode: "lineage-only" }),
      {
        sessionMode: "lineage-only",
        seededSessionMode: "lineage-only",
        inheritsConversationContext: false,
        taskDelivery: "artifact",
      },
    );
    assert.deepEqual(
      testApi.resolveLaunchBehavior({ name: "A", task: "T" }, { sessionMode: "fork" }),
      {
        sessionMode: "fork",
        seededSessionMode: "fork",
        inheritsConversationContext: true,
        taskDelivery: "direct",
      },
    );
    assert.deepEqual(
      testApi.resolveLaunchBehavior(
        { name: "A", task: "T", fork: true },
        { sessionMode: "lineage-only" },
      ),
      {
        sessionMode: "fork",
        seededSessionMode: "fork",
        inheritsConversationContext: true,
        taskDelivery: "direct",
      },
    );
  });

  it("buildSubagentToolAllowlist preserves requested tools and adds child control tools", () => {
    assert.equal(
      testApi.buildSubagentToolAllowlist("read,bash,web_search"),
      "read,bash,web_search,caller_ping,subagent_done,subagent_wait",
    );
  });

  it("buildSubagentToolAllowlist returns null without an explicit tool restriction", () => {
    assert.equal(testApi.buildSubagentToolAllowlist(undefined), null);
    assert.equal(testApi.buildSubagentToolAllowlist(""), null);
  });

  it("buildPiPromptArgs inserts separator for artifact-backed launches with skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: "review,lint", taskDelivery: "artifact", taskArg: "@artifact.md" }),
      ["", "/skill:review", "/skill:lint", "@artifact.md"],
    );
  });

  it("buildPiPromptArgs omits separator for artifact-backed launches without skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: undefined, taskDelivery: "artifact", taskArg: "@artifact.md" }),
      ["@artifact.md"],
    );
  });

  it("buildPiPromptArgs omits separator for direct launches with skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: "review", taskDelivery: "direct", taskArg: "do the task" }),
      ["/skill:review", "do the task"],
    );
  });

  it("loads available-skills from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "available-skills-test-agent",
        [
          "name: available-skills-test-agent",
          "model: anthropic/test-available-skills",
          "available-skills: commit, testing-strategy",
        ].join("\n"),
      );
      writeAgentFile(
        projectAgentsDir,
        "all-skills-test-agent",
        ["name: all-skills-test-agent", "model: anthropic/test-all-skills"].join("\n"),
      );

      assert.equal(
        testApi.loadAgentDefaults("available-skills-test-agent")?.availableSkills,
        "commit, testing-strategy",
      );
      assert.equal(testApi.loadAgentDefaults("all-skills-test-agent")?.availableSkills, undefined);
    });
  });

  describe("resolveSubagentSkillPaths", () => {
    const skillCommand = (name: string, scope = "user") => ({
      name: `skill:${name}`,
      source: "skill",
      sourceInfo: { path: `/skills/${name}/SKILL.md`, scope },
    });
    const commands = [
      { name: "plan", source: "extension", sourceInfo: { path: "/ext/plan.ts", scope: "user" } },
      skillCommand("commit"),
      skillCommand("code-reviewer"),
      skillCommand("testing-strategy"),
      skillCommand("unrelated"),
    ];

    it("leaves skill discovery unrestricted without available-skills", () => {
      assert.equal(
        testApi.resolveSubagentSkillPaths({ effectiveSkills: "code-reviewer", commands }),
        null,
      );
    });

    it("limits the child to auto-loaded and listed skills", () => {
      assert.deepEqual(
        testApi.resolveSubagentSkillPaths({
          availableSkills: "testing-strategy, commit, code-reviewer, not-installed",
          effectiveSkills: "code-reviewer",
          commands,
        }),
        [
          "/skills/code-reviewer/SKILL.md",
          "/skills/testing-strategy/SKILL.md",
          "/skills/commit/SKILL.md",
        ],
      );
    });

    it("treats none as an empty list", () => {
      assert.deepEqual(testApi.resolveSubagentSkillPaths({ availableSkills: "none", commands }), []);
      assert.deepEqual(
        testApi.resolveSubagentSkillPaths({
          availableSkills: "none",
          effectiveSkills: "code-reviewer",
          commands,
        }),
        ["/skills/code-reviewer/SKILL.md"],
      );
    });

    it("keeps project skills available", () => {
      assert.deepEqual(
        testApi.resolveSubagentSkillPaths({
          availableSkills: "commit",
          commands: [...commands, skillCommand("project-design", "project")],
        }),
        ["/skills/commit/SKILL.md", "/skills/project-design/SKILL.md"],
      );
    });

    it("stays unrestricted when an auto-loaded skill cannot be located", () => {
      assert.equal(
        testApi.resolveSubagentSkillPaths({
          availableSkills: "commit",
          effectiveSkills: "not-installed",
          commands,
        }),
        null,
      );
    });
  });

  it("lists visible agents from discovery", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "visible-discovery-test-agent",
        [
          "name: visible-discovery-test-agent",
          "description: Visible test agent",
          "model: anthropic/test-visible",
        ].join("\n"),
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.ok(agents.some((agent: any) => agent.name === "visible-discovery-test-agent"));
      assert.match(result.content[0].text, /visible-discovery-test-agent/);
    });
  });

  it("hides disable-model-invocation agents from listings but keeps direct loading", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "hidden-discovery-test-agent",
        [
          "name: hidden-discovery-test-agent",
          "description: Hidden test agent",
          "model: anthropic/test-hidden",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "hidden-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /hidden-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("hidden-discovery-test-agent");
      assert.ok(loaded, "expected hidden agent to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-hidden");
      assert.equal(loaded.body, "You are the hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });

  it("lets a hidden project agent shadow a visible global agent", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir, globalAgentsDir }) => {
      writeAgentFile(
        globalAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Global visible agent",
          "model: anthropic/test-global",
        ].join("\n"),
        "You are the global visible agent.",
      );
      writeAgentFile(
        projectAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Project hidden agent",
          "model: anthropic/test-project",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the project hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "shadowed-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /shadowed-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("shadowed-discovery-test-agent");
      assert.ok(loaded, "expected project override to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-project");
      assert.equal(loaded.body, "You are the project hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });
});
describe("caller ping resume guidance", () => {
  it("directs the parent to resume the exited child with guidance and the exact session path", () => {
    const sessionPath = '/tmp/child "review"\\session.jsonl';
    const guidance = formatCallerPingResumeGuidance(sessionPath);
    assert.match(guidance, /child exited after requesting help/);
    assert.match(guidance, /reply in the parent conversation alone does not reach the child/);
    const invocation = guidance.match(/subagent_resume\((\{.*\})\)/);
    assert.ok(invocation, "expected an actionable subagent_resume call");
    const args = JSON.parse(invocation[1]);
    assert.equal(args.sessionPath, sessionPath);
    assert.equal(typeof args.message, "string");
    assert.ok(args.message.trim());
  });
});

describe("subagent-done.ts", () => {
  async function withCompletionHarness(
    autoExit: boolean,
    run: (harness: any) => Promise<void> | void,
    completionMode = "task",
  ) {
    const dir = createTestDir();
    const sessionFile = join(dir, "child.jsonl");
    const saved = process.env.PI_SUBAGENT_SESSION;
    const savedAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
    const savedMode = process.env.PI_SUBAGENT_COMPLETION_MODE;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = autoExit ? "1" : "0";
    if (completionMode === "unset") delete process.env.PI_SUBAGENT_COMPLETION_MODE;
    else process.env.PI_SUBAGENT_COMPLETION_MODE = completionMode;
    const mock = createMockExtensionApi();
    let shutdowns = 0;
    const ctx = { shutdown() { shutdowns++; }, hasPendingMessages: () => false };
    try {
      subagentDoneExtension(mock.api);
      const fire = async (event: string, data: any = {}) => {
        for (const handler of mock.registeredEvents.get(event) ?? []) await handler(data, ctx);
      };
      const tool = (name: string) => {
        const registered = mock.registeredTools.find((tool) => tool.name === name);
        assert.ok(registered, `${name} must be registered`);
        return registered;
      };
      const stop = async (stopReason: string = "stop") => {
        await fire("agent_end", { messages: [{ role: "assistant", stopReason }] });
        await fire("agent_settled");
      };
      await fire("agent_start");
      await run({ ...mock, ctx, fire, tool, stop, sessionFile, shutdowns: () => shutdowns });
    } finally {
      restoreEnvVar("PI_SUBAGENT_SESSION", saved);
      restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", savedAutoExit);
      restoreEnvVar("PI_SUBAGENT_COMPLETION_MODE", savedMode);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("requires explicit task mode before exposing completion tools or closing a child", async () => {
    for (const mode of ["user", "unset"]) {
      await withCompletionHarness(true, async ({ registeredTools, stop, sentMessages, shutdowns, sessionFile }) => {
        assert.deepEqual(registeredTools.map((tool: any) => tool.name), []);
        await stop();
        assert.equal(sentMessages.length, 0);
        assert.equal(shutdowns(), 0, "an inherited auto-exit flag must not close a user-driven session");
        assert.equal(existsSync(`${sessionFile}.exit`), false);
      }, mode);
    }
  });

  it("distinguishes parent help requests from local waits in tool guidance", async () => {
    await withCompletionHarness(false, async ({ tool }) => {
      const wait = tool("subagent_wait");
      assert.match(wait.description, /without notifying the parent/i);
      assert.match(wait.parameters.properties.reason.description, /not sent to the parent/i);
      assert.match(wait.promptGuidelines.join(" "), /caller_ping/);
      assert.match(wait.promptGuidelines.join(" "), /already-running nested agent/);
      assert.match(wait.promptGuidelines.join(" "), /directly in this tab/);

      const ping = tool("caller_ping");
      assert.match(ping.promptSnippet, /parent/i);
      assert.match(ping.promptGuidelines.join(" "), /decision, clarification, approval, or action/);
      assert.match(ping.promptGuidelines.join(" "), /exits your session/);
      assert.match(ping.description, /subagent_resume/);
      assert.match(ping.parameters.properties.message.description, /blocker/i);
    });
  });

  it("returns the supplied handoff through the sidecar and a terminating tool result", async () => {
    await withCompletionHarness(false, async ({ tool, ctx, sessionFile, shutdowns, stop, sentMessages }) => {
      const result = await tool("subagent_done").execute("done", { summary: "  Plan ready.  " }, undefined, undefined, ctx);
      assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")), {
        type: "done", summary: "Plan ready.",
      });
      assert.equal(result.details.summary, "Plan ready.");
      assert.equal(result.terminate, true);
      assert.equal(shutdowns(), 1);
      await stop();
      assert.equal(sentMessages.length, 0, "never remind after an explicit exit");
    });
  });

  it("keeps legacy empty-argument completion calls working", async () => {
    await withCompletionHarness(false, async ({ tool, ctx, sessionFile }) => {
      const result = await tool("subagent_done").execute("done", {}, undefined, undefined, ctx);
      assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")), { type: "done" });
      assert.equal(result.terminate, true);
    });
  });

  it("rejects blank handoffs without closing the child", async () => {
    await withCompletionHarness(false, async ({ tool, ctx, sessionFile, shutdowns }) => {
      await assert.rejects(
        tool("subagent_done").execute("done", { summary: "  " }, undefined, undefined, ctx),
        /summary/i,
      );
      assert.equal(existsSync(`${sessionFile}.exit`), false);
      assert.equal(shutdowns(), 0);
    });
  });

  it("reminds once after a normal unmarked stop, rearming only on new input", async () => {
    await withCompletionHarness(false, async ({ fire, stop, sentMessages, shutdowns }) => {
      await stop();
      assert.equal(sentMessages.length, 1);
      assert.match(sentMessages[0].message.content, /subagent_done/);
      assert.match(sentMessages[0].message.content, /caller_ping/);
      assert.match(sentMessages[0].message.content, /subagent_wait/);
      assert.match(sentMessages[0].message.content, /does not notify the parent/);
      assert.deepEqual(sentMessages[0].options, { triggerTurn: true, deliverAs: "followUp" });
      await fire("agent_start");
      await stop();
      assert.equal(sentMessages.length, 1, "no repeated reminder loop");
      await fire("input", { source: "interactive" });
      await fire("agent_start");
      await stop();
      assert.equal(sentMessages.length, 2);
      assert.equal(shutdowns(), 0, "text-only stops never close a manual child");
    });
  });

  for (const autoExit of [false, true]) {
    it(`keeps an intentional wait open with auto-exit=${autoExit}, then resumes normal handling`, async () => {
      await withCompletionHarness(autoExit, async ({ tool, ctx, stop, fire, sentMessages, shutdowns, sessionFile }) => {
        const result = await tool("subagent_wait").execute("wait", { reason: "Waiting for the reviewer." }, undefined, undefined, ctx);
        assert.equal(result.terminate, true);
        await stop("toolUse");
        assert.equal(shutdowns(), 0);
        assert.equal(sentMessages.length, 0);
        assert.equal(existsSync(`${sessionFile}.exit`), false);
        // Child result notifications start a new run without an input event.
        await fire("agent_start");
        await stop();
        assert.equal(shutdowns(), autoExit ? 1 : 0);
        assert.equal(sentMessages.length, autoExit ? 0 : 1);
      });
    });
  }

  it("does not remind after aborts, provider errors, truncation, or tool-ending runs", async () => {
    for (const reason of ["aborted", "error", "length", "toolUse"]) {
      await withCompletionHarness(false, async ({ stop, sentMessages }) => {
        await stop(reason);
        assert.equal(sentMessages.length, 0, reason);
      });
    }
  });

  it("does not interrupt already queued follow-ups", async () => {
    await withCompletionHarness(false, async ({ ctx, stop, sentMessages }) => {
      ctx.hasPendingMessages = () => true;
      await stop();
      assert.equal(sentMessages.length, 0);
    });
  });

  it("terminates caller_ping without queuing a completion reminder", async () => {
    await withCompletionHarness(false, async ({ tool, ctx, stop, sentMessages, shutdowns }) => {
      const result = await tool("caller_ping").execute("ping", { message: "Need parent guidance." }, undefined, undefined, ctx);
      assert.equal(result.terminate, true);
      await stop();
      assert.equal(shutdowns(), 1);
      assert.equal(sentMessages.length, 0);
    });
  });

  describe("shouldMarkUserTookOver", () => {
    it("ignores the initial injected task before the first agent run", () => {
      assert.equal(shouldMarkUserTookOver(false), false);
    });

    it("treats later input as manual takeover", () => {
      assert.equal(shouldMarkUserTookOver(true), true);
    });
  });

  describe("shouldAutoExitOnAgentEnd", () => {
    it("auto-exits after normal completion when there was no takeover", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentEnd(false, messages), true);
    });

    it("auto-exits after normal completion even when the user sent the prompt", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentEnd(true, messages), true);
    });

    it("stays open after Escape aborts the run", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(shouldAutoExitOnAgentEnd(false, messages), false);
    });

    it("still exits when the latest turn ended with stopReason=error", () => {
      // Auto-exit subagents must shut down on retry-exhaustion errors so the
      // parent is woken. The error sidecar (written separately) carries the
      // failure detail; staying open would just strand the worker.
      const messages = [{ role: "assistant", stopReason: "error", errorMessage: "529 overloaded" }];
      assert.equal(shouldAutoExitOnAgentEnd(false, messages), true);
    });
  });

  describe("findLatestAssistantError", () => {
    it("returns the error info from a stopReason=error message", () => {
      const messages = [
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
        { role: "toolResult", content: [] },
        { role: "assistant", stopReason: "error", errorMessage: "Anthropic 529 Overloaded" },
      ];
      assert.deepEqual(findLatestAssistantError(messages), {
        errorMessage: "Anthropic 529 Overloaded",
        stopReason: "error",
      });
    });

    it("returns null when the latest assistant turn completed normally", () => {
      const messages = [
        { role: "assistant", stopReason: "error", errorMessage: "old failure" },
        { role: "user", content: [] },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
      ];
      assert.equal(findLatestAssistantError(messages), null);
    });

    it("returns null when the latest assistant turn was aborted by the user", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(findLatestAssistantError(messages), null);
    });

    it("falls back to a placeholder when stopReason=error has no errorMessage field", () => {
      const messages = [{ role: "assistant", stopReason: "error" }];
      const info = findLatestAssistantError(messages);
      assert.ok(info);
      assert.equal(info!.stopReason, "error");
      assert.match(info!.errorMessage, /stopReason=error/);
    });

    it("returns null when messages is undefined or empty", () => {
      assert.equal(findLatestAssistantError(undefined), null);
      assert.equal(findLatestAssistantError([]), null);
    });
  });
});

describe("cmux.ts interpretExitSidecar", () => {
  const { interpretExitSidecar } = __pollForExitTest__;

  it("decodes ping payloads", () => {
    assert.deepEqual(
      interpretExitSidecar({ type: "ping", name: "Worker", message: "need help" }),
      {
        reason: "ping",
        exitCode: 0,
        ping: { name: "Worker", message: "need help" },
      },
    );
  });

  it("decodes done payloads", () => {
    assert.deepEqual(interpretExitSidecar({ type: "done" }), {
      reason: "done",
      exitCode: 0,
    });
  });

  it("carries an explicit completion summary before transcript flushing", () => {
    assert.deepEqual(interpretExitSidecar({ type: "done", summary: "Plan ready." }), {
      reason: "done", exitCode: 0, summary: "Plan ready.",
    });
    for (const summary of [null, 42, "", "  "]) {
      assert.deepEqual(interpretExitSidecar({ type: "done", summary }), {
        reason: "done", exitCode: 0,
      });
    }
  });

  it("decodes error payloads and propagates the message with a non-zero exit code", () => {
    assert.deepEqual(
      interpretExitSidecar({
        type: "error",
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
        stopReason: "error",
      }),
      {
        reason: "error",
        exitCode: 1,
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
      },
    );
  });

  it("falls back to a placeholder when error payload has no errorMessage", () => {
    const result = interpretExitSidecar({ type: "error" });
    assert.equal(result.reason, "error");
    assert.equal(result.exitCode, 1);
    assert.match(result.errorMessage ?? "", /no errorMessage/);
  });

  it("treats unknown payload shapes as done", () => {
    assert.deepEqual(interpretExitSidecar({}), { reason: "done", exitCode: 0 });
    assert.deepEqual(interpretExitSidecar(null), { reason: "done", exitCode: 0 });
  });
});
describe("commands", () => {
  it("/iterate always starts a user-driven fork, with an optional task as its first message", async () => {
    const { api, registeredCommands, sentUserMessages } = createMockExtensionApi();
    const starts: Array<{
      params: Record<string, unknown>;
      ctx: unknown;
      options: Record<string, unknown>;
    }> = [];
    let waitForIdleCalls = 0;
    const parentBranch = [MODEL_CHANGE, USER_MSG, ASSISTANT_MSG];
    const commandCtx = {
      ui: { notify() {} },
      sessionManager: {
        getSessionFile: () => "/tmp/parent.jsonl",
        getLeafId: () => ASSISTANT_MSG.id,
        getBranch: () => parentBranch,
      },
      async waitForIdle() {
        waitForIdleCalls += 1;
      },
    };

    (subagentsModule as any).__test__.registerIterateCommand(
      api,
      async (
        params: Record<string, unknown>,
        ctx: unknown,
        options: Record<string, unknown>,
      ) => {
        starts.push({ params, ctx, options });
        return { surface: "test-surface" };
      },
    );

    const iterate = registeredCommands.find((command) => command.name === "iterate");
    assert.ok(iterate, "expected /iterate to be registered");

    await iterate.handler("Fix the bug", commandCtx);
    await iterate.handler("", commandCtx);

    assert.equal(sentUserMessages.length, 0);
    assert.equal(waitForIdleCalls, 2);
    assert.deepEqual(starts, [
      {
        params: {
          name: "Iterate",
          task: "Fix the bug",
          fork: true,
          interactive: true,
          completionMode: "user",
        },
        ctx: commandCtx,
        options: { forkFromEntryId: ASSISTANT_MSG.id, parentBranch },
      },
      {
        params: {
          name: "Iterate",
          task: "The user wants to do some hands-on work. Help them with whatever they need.",
          fork: true,
          interactive: true,
          completionMode: "user",
        },
        ctx: commandCtx,
        options: { forkFromEntryId: ASSISTANT_MSG.id, parentBranch },
      },
    ]);
  });
});

describe("tool registration", () => {
  it("defaults resumed subagents to auto-exit and non-interactive tracking", () => {
    const testApi = (subagentsModule as any).__test__;

    assert.deepEqual(testApi.resolveResumeLaunchBehavior({}), {
      autoExit: true,
      interactive: false,
      completionMode: "task",
    });
    assert.deepEqual(testApi.resolveResumeLaunchBehavior({ autoExit: false }), {
      autoExit: false,
      interactive: true,
      completionMode: "task",
    });
  });

  it("preserves a user-driven lifecycle on resume unless explicitly changed", () => {
    const testApi = (subagentsModule as any).__test__;
    const entries = [{ type: "custom", customType: "subagent_lifecycle", data: { completionMode: "user" } }];
    assert.deepEqual(testApi.resolveResumeLaunchBehavior({ autoExit: true }, entries), {
      autoExit: false, interactive: true, completionMode: "user",
    });
    assert.deepEqual(testApi.resolveResumeLaunchBehavior({ completionMode: "task" }, entries), {
      autoExit: true, interactive: false, completionMode: "task",
    });
  });

  it("writes explicit lifecycle environment values without changing notification policy", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.deepEqual(testApi.buildSubagentLifecycleEnv("user", true), [
      "PI_SUBAGENT_COMPLETION_MODE=user", "PI_SUBAGENT_AUTO_EXIT=0",
    ]);
    assert.deepEqual(testApi.buildSubagentLifecycleEnv("task", false), [
      "PI_SUBAGENT_COMPLETION_MODE=task", "PI_SUBAGENT_AUTO_EXIT=0",
    ]);
    assert.deepEqual(testApi.buildSubagentLifecycleEnv("task", true), [
      "PI_SUBAGENT_COMPLETION_MODE=task", "PI_SUBAGENT_AUTO_EXIT=1",
    ]);
    assert.equal(testApi.buildSubagentToolAllowlist("read,bash", "user"), "read,bash");
    assert.equal(testApi.resolveEffectiveInteractive({ interactive: true, completionMode: "task" }), true);
    assert.equal(testApi.resolveEffectiveInteractive({ interactive: false, completionMode: "user" }), false);
  });

  it("expands spawning false to deny subagent interruption", () => {
    const testApi = (subagentsModule as any).__test__;
    const denied = testApi.resolveDenyTools({ spawning: false });

    assert.equal(denied.has("subagent"), true);
    assert.equal(denied.has("subagent_interrupt"), true);
    assert.equal(denied.has("subagent_resume"), true);
  });

  it("renders partial subagent tool-call args without throwing", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const theme = {
      fg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
    const rendered = subagentTool.renderCall({}, theme);
    const output = rendered.render(80).join("\n");

    assert.match(output, /\(unnamed\)/);
  });

  it("registers subagent_resume with an autoExit override", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const resumeTool = registeredTools.find((tool) => tool.name === "subagent_resume");
    assert.ok(resumeTool, "expected subagent_resume tool to be registered");

    const autoExitSchema = resumeTool.parameters.properties.autoExit;
    assert.equal(autoExitSchema.type, "boolean");
    assert.match(autoExitSchema.description, /Defaults to true/);
  });

  it("keeps spawn tool prompt snippets short and the no-polling contract in the description", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    for (const name of ["subagent", "subagent_resume", "subagent_interrupt", "subagents_list"]) {
      const tool = registeredTools.find((registered) => registered.name === name);
      assert.ok(tool, `expected ${name} tool to be registered`);
      assert.ok(
        tool.promptSnippet.length <= 100,
        `${name} promptSnippet repeats in every system prompt and must stay one short line`,
      );
    }

    for (const name of ["subagent", "subagent_resume"]) {
      const tool = registeredTools.find((registered) => registered.name === name);
      assert.match(tool.description, /returns immediately/i);
      assert.match(tool.description, /poll/i);
    }

    const subagentTool = registeredTools.find((registered) => registered.name === "subagent");
    assert.match(subagentTool.description, /subagents_list/);
    assert.match(subagentTool.description, /output contract/i);
  });
});

describe("extension session lifecycle", () => {
  it("rearms background polling after a replacement session starts", async () => {
    const mock = createMockExtensionApi();
    subagentsModule.default(mock.api);
    const sessionStart = mock.registeredEvents.get("session_start")?.[0];
    const sessionShutdown = mock.registeredEvents.get("session_shutdown")?.[0];

    assert.ok(sessionStart);
    assert.ok(sessionShutdown);

    await sessionShutdown({ reason: "new" }, {});
    assert.equal(subagentsModule.__test__.getModuleAbortSignal().aborted, true);

    await sessionStart({ reason: "new" }, {});
    assert.equal(subagentsModule.__test__.getModuleAbortSignal().aborted, false);
  });
});

describe("subagent activity snapshots", () => {
  function validActivity(overrides: Record<string, unknown> = {}) {
    return {
      version: 1,
      runningChildId: "child-1",
      createdAt: 1_000,
      updatedAt: 1_000,
      sequence: 1,
      latestEvent: "session_start",
      phase: "starting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
      ...overrides,
    };
  }

  it("writes and validates activity files by running child id", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-1");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.toolExecutionStart("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-1");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "active");
      assert.equal(read.activity.activeScope, "tool");
      assert.equal(read.activity.toolName, "bash");

      assert.deepEqual(readSubagentActivityFile(activityFile, "other-child"), {
        ok: false,
        reason: "wrong-id",
      });
    });
  });

  it("records waiting and final done states", () => {
    withTempDir((dir) => {
      let currentNow = 2_000;
      const activityFile = getSubagentActivityFile(dir, "child-2");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-2",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      currentNow = 3_000;
      recorder.agentEndWaiting();
      let read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "waiting");
      assert.equal(read.activity.waitingSince, 3_000);

      currentNow = 4_000;
      recorder.subagentDone();
      read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "done");
      assert.equal(read.activity.agentActive, false);
    });
  });

  it("rejects malformed activity fields used by classification and rendering", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const cases = [
        { activeSince: "bad" },
        { waitingSince: "bad" },
        { activeScope: "database" },
        { latestEvent: "unknown" },
        { runningChildId: 42 },
        { toolActive: "yes" },
        { toolName: "bad\nname" },
      ];

      for (const [index, overrides] of cases.entries()) {
        const activityFile = getSubagentActivityFile(dir, `child-${index}`);
        const activity = validActivity({ runningChildId: `child-${index}`, ...overrides });
        writeFileSync(activityFile, `${JSON.stringify(activity)}\n`);

        const read = readSubagentActivityFile(activityFile, `child-${index}`);
        assert.equal(read.ok, false);
        assert.equal((read as { ok: false; reason: string }).reason, "invalid");
      }
    });
  });

  it("does not let tool_result resurrect finished tool activity", () => {
    withTempDir((dir) => {
      let currentNow = 1_000;
      const activityFile = getSubagentActivityFile(dir, "child-3");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-3",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      recorder.agentStart();
      recorder.turnStart(1);
      currentNow = 2_000;
      recorder.toolExecutionStart("tool-1", "bash");
      currentNow = 3_000;
      recorder.toolExecutionEnd("tool-1", "bash");
      currentNow = 4_000;
      recorder.toolResult("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-3");
      assert.ok(read.ok);
      assert.equal(read.activity.toolActive, false);
      assert.equal(read.activity.activeScope, "turn");
    });
  });

  it("does not mark reload shutdown as the final done snapshot", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-4");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-4",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.sessionShutdown("reload");

      const read = readSubagentActivityFile(activityFile, "child-4");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "starting");
      assert.equal(read.activity.latestEvent, "session_start");
    });
  });

  it("cancels pending throttled writes on reload shutdown", async () => {
    const dir = createTestDir();
    try {
      await new Promise<void>((resolve) => {
        let currentNow = 1_000;
        const activityFile = getSubagentActivityFile(dir, "child-5");
        const recorder = createSubagentActivityRecorder({
          runningChildId: "child-5",
          activityFile,
          now: () => currentNow,
        });

        recorder.sessionStart();
        currentNow = 1_100;
        recorder.messageUpdate("delta");
        recorder.sessionShutdown("reload");

        setTimeout(() => {
          const read = readSubagentActivityFile(activityFile, "child-5");
          assert.ok(read.ok);
          assert.equal(read.activity.phase, "starting");
          assert.equal(read.activity.latestEvent, "session_start");
          resolve();
        }, 650);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("subagent interruption", () => {
  function makeRunning(overrides: Record<string, unknown> = {}) {
    return {
      id: "a1",
      name: "Worker",
      task: "",
      surface: "pane-1",
      startTime: 0,
      sessionFile: "worker.jsonl",
      interactive: false,
      statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
      ...overrides,
    };
  }

  it("registers subagent_interrupt in the main session extension", () => {
    const { api, registeredTools } = createMockExtensionApi();

    (subagentsModule as any).default(api);

    assert.equal(registeredTools.some((tool) => tool.name === "subagent_interrupt"), true);
  });

  it("resolves interrupt targets by exact id and reports name ambiguity", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning({ id: "a1", name: "Worker", surface: "a1", sessionFile: "a1.jsonl" }));
      runningMap.set("b2", makeRunning({ id: "b2", name: "Worker", surface: "b2", sessionFile: "b2.jsonl" }));
      runningMap.set("c3", makeRunning({ id: "c3", name: "Scout", surface: "c3", sessionFile: "c3.jsonl" }));

      const byId = testApi.resolveInterruptTarget({ id: "c3", name: "Worker" });
      assert.equal(byId.running.id, "c3");

      const ambiguous = testApi.resolveInterruptTarget({ name: "Worker" });
      assert.match(ambiguous.error, /Ambiguous subagent name/);
    } finally {
      runningMap.clear();
    }
  });

  it("returns an explicit error when Escape delivery fails", () => {
    const testApi = (subagentsModule as any).__test__;
    let aborted = false;
    const running = makeRunning({
      abortController: {
        abort() {
          aborted = true;
        },
      },
    });

    const result = testApi.requestSubagentInterrupt(running, () => {
      throw new Error("mux write failed");
    });

    assert.match(result.error, /Failed to send Escape/);
    assert.equal(aborted, false);
    assert.equal("interruptRequested" in running, false);
  });

  it("leaves status unchanged when Escape delivery fails in the tool path", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 5_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 5_000,
        activityLabel: "bash",
      },
      5_000,
    );

    try {
      runningMap.set("a1", makeRunning({ statusState: activeState }));

      const result = withMockedNow(20_000, () => testApi.handleSubagentInterrupt({ name: "Worker" }, () => {
        throw new Error("mux write failed");
      }));

      assert.match(result.content[0].text, /Failed to send Escape/);
      assert.equal(classifyStatus(runningMap.get("a1").statusState, 20_000).kind, "active");
    } finally {
      runningMap.clear();
    }
  });

  it("sends Escape without aborting or mutating running state", () => {
    const testApi = (subagentsModule as any).__test__;
    let aborted = false;
    let sentSurface = "";
    const running = makeRunning({
      abortController: {
        abort() {
          aborted = true;
        },
      },
    });

    const result = testApi.requestSubagentInterrupt(running, (surface: string) => {
      sentSurface = surface;
    });

    assert.deepEqual(result, { ok: true });
    assert.equal(sentSurface, "pane-1");
    assert.equal(aborted, false);
    assert.equal("interruptRequested" in running, false);
  });

  it("refreshes the latest activity snapshot before forcing local interrupt waiting", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let sentSurface = "";
    runningMap.clear();

    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const activityFile = getSubagentActivityFile(dir, "a1");
      const activity = {
        version: 1,
        runningChildId: "a1",
        createdAt: 1_000,
        updatedAt: 19_000,
        sequence: 7,
        latestEvent: "tool_execution_start",
        phase: "active",
        agentActive: true,
        turnActive: true,
        providerActive: false,
        toolActive: true,
        activeScope: "tool",
        activeSince: 19_000,
        toolName: "bash",
      };
      writeFileSync(activityFile, `${JSON.stringify(activity)}\n`);

      try {
        runningMap.set("a1", makeRunning({
          activityFile,
          statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
        }));

        withMockedNow(20_000, () => testApi.handleSubagentInterrupt({ name: "Worker" }, (surface: string) => {
          sentSurface = surface;
        }));

        assert.equal(sentSurface, "pane-1");
        const state = runningMap.get("a1").statusState;
        const snapshot = classifyStatus(state, 20_000);
        assert.equal(snapshot.kind, "waiting");
        assert.equal(snapshot.activityLabel, "interrupted");
        assert.equal(state.lastActivityAtMs, 20_000);
        assert.equal(state.lastActivitySequence, 7);
        assert.equal(state.localOverrideSequence, 7);
      } finally {
        runningMap.clear();
      }
    });
  });

  it("acknowledges Pi-backed interrupt requests and forces local status waiting", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let sentSurface = "";
    runningMap.clear();

    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 5_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 5_000,
        activityLabel: "bash",
      },
      5_000,
    );

    try {
      runningMap.set("a1", makeRunning({ statusState: activeState }));

      const result = withMockedNow(20_000, () => testApi.handleSubagentInterrupt({ name: "Worker" }, (surface: string) => {
        sentSurface = surface;
      }));

      assert.equal(sentSurface, "pane-1");
      assert.equal(result.content[0].text, 'Interrupt requested for subagent "Worker".');
      assert.deepEqual(result.details, { id: "a1", name: "Worker", status: "interrupt_requested" });
      const snapshot = classifyStatus(runningMap.get("a1").statusState, 20_000);
      assert.equal(snapshot.kind, "waiting");
      assert.equal(snapshot.activityLabel, "interrupted");
      assert.equal(runningMap.has("a1"), true);
    } finally {
      runningMap.clear();
    }
  });

  it("sends Escape again for repeated interrupt requests", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    const surfaces: string[] = [];
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning());

      testApi.handleSubagentInterrupt({ name: "Worker" }, (surface: string) => {
        surfaces.push(surface);
      });
      testApi.handleSubagentInterrupt({ name: "Worker" }, (surface: string) => {
        surfaces.push(surface);
      });

      assert.deepEqual(surfaces, ["pane-1", "pane-1"]);
      assert.equal(runningMap.has("a1"), true);
    } finally {
      runningMap.clear();
    }
  });

  it("rejects Claude-backed interrupt requests before delivery", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let delivered = false;
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning({ cli: "claude" }));

      const result = testApi.handleSubagentInterrupt({ name: "Worker" }, () => {
        delivered = true;
      });

      assert.equal(delivered, false);
      assert.match(result.content[0].text, /currently supported only for Pi-backed subagents/i);
      assert.deepEqual(result.details, {
        error: "claude interrupt unsupported",
        id: "a1",
        name: "Worker",
      });
    } finally {
      runningMap.clear();
    }
  });

  it("formats exit code 130 as an ordinary failure", () => {
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
      {
        exitCode: 130,
        elapsed: 61,
        summary: "Sub-agent exited with code 130",
        sessionFile: "/tmp/subagent.jsonl",
      },
      "Worker",
    );

    assert.match(presentation, /failed \(exit code 130\)/);
    assert.doesNotMatch(presentation, /interrupted/);
    assert.match(presentation, /Resume: pi --session/);
  });

  it("renders a clear provider/agent error when errorMessage is set", () => {
    // Previously, an overload retry-exhaustion produced exitCode 0 with a
    // stale summary — the orchestrator thought the subagent finished
    // quickly. With the error sidecar plumbed through, the presentation
    // must call out the failure, include the underlying error, and tell the
    // orchestrator how to recover.
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
      {
        exitCode: 1,
        elapsed: 14,
        summary: "ignored when errorMessage is present",
        sessionFile: "/tmp/subagent.jsonl",
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
      },
      "Worker",
    );

    assert.match(presentation, /Sub-agent "Worker" failed/);
    assert.match(presentation, /provider\/agent error — auto-retry exhausted/);
    assert.match(presentation, /Error: Anthropic 529 Overloaded after 3 retries/);
    assert.match(presentation, /subagent_resume/);
    assert.match(presentation, /Resume: pi --session/);
    assert.doesNotMatch(presentation, /ignored when errorMessage is present/);
  });
});

describe("subagent status renderer", () => {
  function createTheme() {
    return {
      fg(_color: string, text: string) {
        return text;
      },
      bg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
  }

  it("renders only capped lines plus overflow", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const visibleLines = [
      "Worker running 5m, active (bash 2m).",
      "Scout running 3m, waiting 1m.",
      "Reviewer running 2m, active (streaming 30s).",
      "Planner running 4m, waiting 2m.",
    ];
    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: {
          lines: visibleLines,
          overflow: 2,
        },
      },
      { expanded: true },
      createTheme(),
    );
    const output = rendered.render(80).join("\n");

    assert.match(output, /Subagent status/);
    for (const line of visibleLines) {
      assert.match(output, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.match(output, /\+2 more running\./);
  });

  it("stays within narrow widths", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: { lines: ["Worker running 5m, active (bash 2m)."], overflow: 0 },
      },
      { expanded: true },
      createTheme(),
    );

    for (const width of [4, 5, 6]) {
      for (const line of rendered.render(width)) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });
});

describe("subagent startup delay", () => {
  it("defaults to 500ms when no env var is set", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.getShellReadyDelayMs, "function");

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    try {
      assert.equal(testApi.getShellReadyDelayMs(), 500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });

  it("uses PI_SUBAGENT_SHELL_READY_DELAY_MS when it is set", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.getShellReadyDelayMs, "function");

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "2500";
    try {
      assert.equal(testApi.getShellReadyDelayMs(), 2500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });
});
describe("subagents widget rendering", () => {
  it("keeps every rendered line within a very narrow width", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderSubagentWidgetLines, "function");

    const originalNow = Date.now;
    Date.now = () => 1_000_000;
    try {
      const lines = testApi.renderSubagentWidgetLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime: 1_000_000 - 13_000,
          sessionFile: "sess1",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 13_000 }),
        },
        {
          id: "a2",
          name: "B",
          task: "",
          surface: "s2",
          startTime: 1_000_000 - 21_000,
          sessionFile: "sess2",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 21_000 }),
        },
        {
          id: "a3",
          name: "C",
          task: "",
          surface: "s3",
          startTime: 1_000_000 - 27_000,
          sessionFile: "sess3",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 27_000 }),
        },
      ], 16);

      assert.deepEqual(
        lines.map((line: string) => visibleWidth(line)),
        [16, 16, 16, 16, 16],
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it("truncates the right-hand status instead of overflowing when it alone is too wide", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.borderLine, "function");

    const line = testApi.borderLine(" A ", " 999 msgs (999.9KB) ", 16);
    assert.equal(visibleWidth(line), 16);
  });

  it("handles ultra-narrow widths without exceeding the width contract", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderSubagentWidgetLines, "function");

    const widths = [0, 1, 2];
    for (const width of widths) {
      const startTime = Date.now() - 5_000;
      const lines = testApi.renderSubagentWidgetLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime,
          sessionFile: "sess1",
          statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
        },
      ], width);

      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });
});

describe("cmux.ts", () => {
  describe("shellEscape", () => {
    it("wraps in single quotes", () => {
      assert.equal(shellEscape("hello"), "'hello'");
    });

    it("escapes single quotes", () => {
      assert.equal(shellEscape("it's"), "'it'\\''s'");
    });

    it("handles empty string", () => {
      assert.equal(shellEscape(""), "''");
    });

    it("handles special characters", () => {
      const input = 'echo "hello $world" && rm -rf /';
      const escaped = shellEscape(input);
      assert.ok(escaped.startsWith("'"));
      assert.ok(escaped.endsWith("'"));
      // Inside single quotes, everything is literal
      assert.ok(escaped.includes("$world"));
    });
  });

  describe("parseCmuxFocusedSnapshot", () => {
    it("parses focused surface and pane refs", () => {
      assert.deepEqual(
        parseCmuxFocusedSnapshot({ focused: { surface_ref: "surface:3", pane_ref: "pane:2" } }),
        { surfaceRef: "surface:3", paneRef: "pane:2" },
      );
    });

    it("does not fall back to caller refs", () => {
      assert.equal(
        parseCmuxFocusedSnapshot({ caller: { surface_ref: "surface:1", pane_ref: "pane:1" } }),
        null,
      );
    });

    it("returns null for malformed values", () => {
      assert.equal(parseCmuxFocusedSnapshot(null), null);
      assert.equal(parseCmuxFocusedSnapshot({ focused: {} }), null);
    });
  });

  describe("parseCmuxJson", () => {
    it("returns null for malformed JSON text", () => {
      assert.equal(parseCmuxJson("not json"), null);
    });

    it("parses valid JSON text", () => {
      assert.deepEqual(parseCmuxJson('{"ok":true}'), { ok: true });
    });
  });

  describe("parseCmuxFocusedSnapshotFromJson", () => {
    it("returns null for malformed JSON text", () => {
      assert.equal(parseCmuxFocusedSnapshotFromJson("not json"), null);
    });

    it("returns null when focused is absent or not an object", () => {
      assert.equal(
        parseCmuxFocusedSnapshotFromJson('{"focused":null,"caller":{"surface_ref":"surface:1","pane_ref":"pane:1"}}'),
        null,
      );
      assert.equal(
        parseCmuxFocusedSnapshotFromJson('{"caller":{"surface_ref":"surface:1","pane_ref":"pane:1"}}'),
        null,
      );
    });

    it("parses focused refs without falling back to caller refs", () => {
      assert.deepEqual(
        parseCmuxFocusedSnapshotFromJson(
          '{"caller":{"surface_ref":"surface:1","pane_ref":"pane:1"},"focused":{"surface_ref":"surface:2","pane_ref":"pane:3"}}',
        ),
        { surfaceRef: "surface:2", paneRef: "pane:3" },
      );
    });
  });

  describe("parseCmuxPaneRefForSurface", () => {
    it("parses top-level pane refs for a surface", () => {
      assert.equal(
        parseCmuxPaneRefForSurface({ surface_ref: "surface:7", pane_ref: "pane:4" }, "surface:7"),
        "pane:4",
      );
    });

    it("parses caller pane refs for identify --surface output", () => {
      assert.equal(
        parseCmuxPaneRefForSurface(
          { caller: { surface_ref: "surface:7", pane_ref: "pane:4" } },
          "surface:7",
        ),
        "pane:4",
      );
    });

    it("returns null when the surface does not match", () => {
      assert.equal(
        parseCmuxPaneRefForSurface({ surface_ref: "surface:8", pane_ref: "pane:4" }, "surface:7"),
        null,
      );
    });
  });

  describe("parseCmuxPaneRefForSurfaceFromJson", () => {
    it("returns null for malformed JSON text", () => {
      assert.equal(parseCmuxPaneRefForSurfaceFromJson("not json", "surface:7"), null);
    });

    it("parses caller refs from cmux identify --surface JSON text", () => {
      assert.equal(
        parseCmuxPaneRefForSurfaceFromJson(
          '{"caller":{"surface_ref":"surface:7","pane_ref":"pane:4"}}',
          "surface:7",
        ),
        "pane:4",
      );
    });
  });

  describe("zellij placement", () => {
    const pane = (overrides: any) => ({
      id: 1,
      is_plugin: false,
      is_floating: false,
      is_selectable: true,
      exited: false,
      pane_rows: 20,
      pane_columns: 80,
      tab_id: 1,
      ...overrides,
    });

    it("matches Zellij direction and minimum split rules", () => {
      assert.equal(predictZellijSplitDirection(pane({ pane_rows: 5, pane_columns: 11 })), "right");
      assert.equal(predictZellijSplitDirection(pane({ pane_rows: 11, pane_columns: 5 })), "down");
      assert.equal(predictZellijSplitDirection(pane({ pane_rows: 5, pane_columns: 10 })), null);
      assert.equal(predictZellijSplitDirection(pane({ pane_rows: 4, pane_columns: 80 })), null);

      assert.equal(canSplitZellijPane(pane({ pane_rows: 5, pane_columns: 11 })), true);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 11, pane_columns: 5 })), true);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 5, pane_columns: 10 })), false);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 4, pane_columns: 80 })), false);

      assert.equal(canSplitZellijPane(pane({ pane_rows: 30, pane_columns: 100 }), 80, 20), false);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 45, pane_columns: 100 }), 80, 20), true);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 30, pane_columns: 170 }), 80, 20), true);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 31, pane_columns: 47 }), 50, 10), false);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 31, pane_columns: 77 }), 50, 10), true);
    });

    it("uses tab-scoped split only when all Zellij split candidates are safe", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 40, pane_columns: 120 }),
          pane({ id: 11, tab_id: 1, pane_rows: 120, pane_columns: 100 }),
          pane({ id: 12, tab_id: 2, pane_rows: 60, pane_columns: 200 }),
        ],
        10,
      );

      assert.deepEqual(plan, {
        mode: "split",
        anchorPaneId: 11,
        targetPaneId: 11,
        tabId: 1,
        splitDirection: "down",
      });
    });

    it("stacks when any Zellij split candidate would fall below Pi's configured minimum", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 100, pane_columns: 47 }),
          pane({ id: 11, tab_id: 1, pane_rows: 31, pane_columns: 77 }),
        ],
        10,
        50,
        10,
      );

      assert.deepEqual(plan, {
        mode: "stack",
        anchorPaneId: 11,
        targetPaneId: 11,
        tabId: 1,
      });
    });

    it("stacks when Zellij would split a pane below Pi's usable minimum", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 20, pane_columns: 20 }),
          pane({ id: 11, tab_id: 1, pane_rows: 18, pane_columns: 60 }),
          pane({ id: 12, tab_id: 1, pane_rows: 10, pane_columns: 70 }),
        ],
        10,
      );

      assert.deepEqual(plan, {
        mode: "stack",
        anchorPaneId: 11,
        targetPaneId: 11,
        tabId: 1,
      });
    });

    it("never chooses the parent pane as the stack target", () => {
      const plan = selectZellijStackPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 60, pane_columns: 200 }),
          pane({ id: 11, tab_id: 1, pane_rows: 10, pane_columns: 20 }),
          pane({ id: 12, tab_id: 1, pane_rows: 8, pane_columns: 30 }),
        ],
        10,
      );

      assert.deepEqual(plan, {
        mode: "stack",
        anchorPaneId: 12,
        targetPaneId: 12,
        tabId: 1,
      });
    });

    it("does not stack when the only usable pane is the parent", () => {
      const plan = selectZellijStackPlacement(
        [pane({ id: 10, tab_id: 1, pane_rows: 60, pane_columns: 200 })],
        10,
      );

      assert.equal(plan, null);
    });

    it("stacks on the largest usable non-parent pane when none can split", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 5, pane_columns: 10 }),
          pane({ id: 11, tab_id: 1, pane_rows: 6, pane_columns: 8 }),
          pane({ id: 12, tab_id: 2, pane_rows: 60, pane_columns: 200 }),
        ],
        10,
      );

      assert.deepEqual(plan, {
        mode: "stack",
        anchorPaneId: 11,
        targetPaneId: 11,
        tabId: 1,
      });
    });

    it("ignores floating, plugin, exited, unselectable, and other-tab panes", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 5, pane_columns: 10 }),
          pane({ id: 11, tab_id: 1, pane_rows: 60, pane_columns: 200, is_floating: true }),
          pane({ id: 12, tab_id: 1, pane_rows: 60, pane_columns: 200, is_plugin: true }),
          pane({ id: 13, tab_id: 1, pane_rows: 60, pane_columns: 200, exited: true }),
          pane({ id: 14, tab_id: 1, pane_rows: 60, pane_columns: 200, is_selectable: false }),
          pane({ id: 15, tab_id: 2, pane_rows: 60, pane_columns: 200 }),
        ],
        10,
      );

      assert.equal(plan, null);
    });

    it("returns null when the parent pane cannot be found", () => {
      assert.equal(selectZellijPlacement([pane({ id: 10 })], 99), null);
    });
  });

  describe("isCmuxAvailable", () => {
    it("returns boolean based on CMUX_SOCKET_PATH", () => {
      // Can't easily mock env in node:test, just verify it returns a boolean
      const result = isCmuxAvailable();
      assert.equal(typeof result, "boolean");
    });
  });

  describe("isWezTermAvailable", () => {
    it("returns boolean based on WEZTERM_UNIX_SOCKET", () => {
      const result = isWezTermAvailable();
      assert.equal(typeof result, "boolean");
    });
  });
});

describe("launch verification (cmux.ts)", () => {
  describe("buildLaunchScript", () => {
    it("places the idempotency guard before the command", () => {
      const scriptPath = "/tmp/launch scripts/it's-a-launch.sh";
      const marker = launchMarkerPath(scriptPath);
      const content = buildLaunchScript("echo hello", {
        scriptPath,
        scriptPreamble: "# preamble line",
      });

      const lines = content.split("\n");
      assert.equal(lines[0], "#!/bin/bash");
      assert.ok(content.includes("# preamble line"));

      const guardCheckIdx = lines.findIndex((l) => l.includes("] && exit 0"));
      const markerCreateIdx = lines.findIndex((l) => l.startsWith(": > "));
      const commandIdx = lines.findIndex((l) => l === "echo hello");
      assert.ok(guardCheckIdx > 0, "guard check line present");
      assert.ok(markerCreateIdx > guardCheckIdx, "marker created after the guard check");
      assert.ok(commandIdx > markerCreateIdx, "command runs after marker creation");

      // Marker path is shell-escaped (path contains a space and a quote).
      assert.ok(lines[guardCheckIdx].includes(shellEscape(marker)));
      assert.ok(lines[markerCreateIdx].includes(shellEscape(marker)));
    });

    it("derives the marker path from the script path", () => {
      assert.equal(launchMarkerPath("/a/b/launch.sh"), "/a/b/launch.sh.started");
    });
  });

  describe("guarded script execution", () => {
    it("is a no-op when executed twice", () => {
      withTempDir((dir) => {
        const scriptPath = join(dir, "launch.sh");
        const logPath = join(dir, "log.txt");
        const content = buildLaunchScript(`echo ran >> ${shellEscape(logPath)}`, { scriptPath });
        writeFileSync(scriptPath, content, { mode: 0o755 });

        execFileSync("bash", [scriptPath]);
        execFileSync("bash", [scriptPath]);
        execFileSync("bash", [scriptPath]);

        assert.ok(existsSync(launchMarkerPath(scriptPath)), "marker file created");
        assert.equal(readFileSync(logPath, "utf8"), "ran\n", "command ran exactly once");
      });
    });
  });

  describe("runLaunchVerifyLoop", () => {
    const instantSleep = async (_ms: number, signal?: AbortSignal) => !signal?.aborted;

    it("does not resend when the marker is already present", async () => {
      let resends = 0;
      const result = await runLaunchVerifyLoop(
        {
          markerExists: () => true,
          resend: () => {
            resends += 1;
          },
          sleep: instantSleep,
        },
        { scheduleMs: [1, 1, 1] },
      );

      assert.equal(result.status, "verified");
      assert.equal(result.resends, 0);
      assert.equal(resends, 0);
    });

    it("resends while the marker is absent, then verifies", async () => {
      let resends = 0;
      let markerPresent = false;
      const result = await runLaunchVerifyLoop(
        {
          markerExists: () => markerPresent,
          resend: () => {
            resends += 1;
            // The resent launch line "executes" before the next check.
            markerPresent = true;
          },
          sleep: instantSleep,
        },
        { scheduleMs: [1, 1, 1] },
      );

      assert.equal(result.status, "verified");
      assert.equal(result.resends, 1);
      assert.equal(resends, 1);
    });

    it("bounds retries and fails when the marker never appears", async () => {
      let resends = 0;
      const result = await runLaunchVerifyLoop(
        {
          markerExists: () => false,
          resend: () => {
            resends += 1;
          },
          sleep: instantSleep,
        },
        { scheduleMs: [1, 1, 1], finalGraceMs: 1 },
      );

      assert.equal(result.status, "failed");
      assert.equal(result.reason, "marker-missing");
      assert.equal(resends, 3, "one resend per schedule slot, no more");
      assert.equal(result.resends, 3);
    });

    it("skips resends while shouldResend returns false (pane not an idle shell)", async () => {
      let resends = 0;
      const result = await runLaunchVerifyLoop(
        {
          markerExists: () => false,
          resend: () => {
            resends += 1;
          },
          shouldResend: () => false,
          sleep: instantSleep,
        },
        { scheduleMs: [1, 1, 1], finalGraceMs: 1 },
      );

      assert.equal(result.status, "failed");
      assert.equal(resends, 0, "never typed into a non-idle pane");
      assert.equal(result.resends, 0);
    });

    it("fails with surface-gone when the resend throws", async () => {
      const result = await runLaunchVerifyLoop(
        {
          markerExists: () => false,
          resend: () => {
            throw new Error("can't find pane: %99");
          },
          sleep: instantSleep,
        },
        { scheduleMs: [1, 1, 1] },
      );

      assert.equal(result.status, "failed");
      assert.equal(result.reason, "surface-gone");
      assert.equal(result.resends, 0);
    });

    it("aborts cleanly via AbortSignal", async () => {
      const controller = new AbortController();
      controller.abort();
      let resends = 0;
      const result = await runLaunchVerifyLoop(
        {
          markerExists: () => false,
          resend: () => {
            resends += 1;
          },
          sleep: instantSleep,
        },
        { scheduleMs: [1, 1, 1], signal: controller.signal },
      );

      assert.equal(result.status, "aborted");
      assert.equal(resends, 0);
    });

    it("uses a bounded default schedule", () => {
      assert.ok(DEFAULT_LAUNCH_VERIFY_SCHEDULE_MS.length >= 3);
      assert.ok(DEFAULT_LAUNCH_VERIFY_SCHEDULE_MS.every((ms) => Number.isInteger(ms) && ms > 0));
    });
  });

  describe("isIdleShellCommand", () => {
    it("recognizes idle shells", () => {
      assert.equal(isIdleShellCommand("zsh"), true);
      assert.equal(isIdleShellCommand("-zsh"), true);
      assert.equal(isIdleShellCommand("bash"), true);
      assert.equal(isIdleShellCommand("/usr/local/bin/fish"), true);
    });

    it("rejects non-shell foreground commands", () => {
      assert.equal(isIdleShellCommand("node"), false);
      assert.equal(isIdleShellCommand("pi"), false);
      assert.equal(isIdleShellCommand("vim"), false);
      assert.equal(isIdleShellCommand("claude"), false);
      assert.equal(isIdleShellCommand(""), false);
    });
  });
});

describe("launch failure handling (index.ts)", () => {
  const testApi = (subagentsModule as any).__test__;

  function makeRunning(overrides: Record<string, unknown> = {}) {
    const startTime = Date.now();
    return {
      id: `launch-fail-${Math.random().toString(16).slice(2, 10)}`,
      name: "Test",
      task: "task",
      surface: "%42",
      startTime,
      sessionFile: "/tmp/session.jsonl",
      launchScriptFile: "/tmp/artifacts/launch.sh",
      interactive: false,
      statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
      ...overrides,
    };
  }

  function withRunningEntry(overrides: Record<string, unknown>, run: (running: any) => void) {
    const runningMap = testApi.runningSubagents as Map<string, any>;
    const running = makeRunning(overrides);
    runningMap.set(running.id, running);
    try {
      run(running);
    } finally {
      runningMap.delete(running.id);
    }
  }

  it("records launch failure and aborts the watcher on failed verification", () => {
    let aborted = false;
    withRunningEntry(
      { abortController: { abort: () => { aborted = true; }, signal: undefined } },
      (running) => {
        const result: LaunchVerifyResult = {
          status: "failed",
          resends: 4,
          elapsedMs: 61000,
          reason: "marker-missing",
        };
        testApi.handleLaunchVerifyResult(running, result);

        assert.deepEqual(running.launchFailure, {
          resends: 4,
          elapsedMs: 61000,
          reason: "marker-missing",
        });
        assert.equal(aborted, true, "watcher aborted so the failure is delivered");
      },
    );
  });

  it("marks verified launches without touching the watcher", () => {
    let aborted = false;
    withRunningEntry(
      { abortController: { abort: () => { aborted = true; }, signal: undefined } },
      (running) => {
        testApi.handleLaunchVerifyResult(running, {
          status: "verified",
          resends: 1,
          elapsedMs: 2000,
        });

        assert.equal(running.launchVerified, true);
        assert.equal(running.launchFailure, undefined);
        assert.equal(aborted, false);
      },
    );
  });

  it("ignores stale results for entries that are no longer tracked", () => {
    let aborted = false;
    const running = makeRunning({
      abortController: { abort: () => { aborted = true; }, signal: undefined },
    });
    // Not added to runningSubagents — e.g. finished, cancelled, or /reload cleanup.
    testApi.handleLaunchVerifyResult(running, {
      status: "failed",
      resends: 4,
      elapsedMs: 61000,
      reason: "marker-missing",
    });

    assert.equal(running.launchFailure, undefined);
    assert.equal(aborted, false);
  });

  it("formats a truthful launch-failure summary with remediation hints", () => {
    const running = makeRunning({
      launchFailure: { resends: 4, elapsedMs: 61000, reason: "marker-missing" },
    });
    const summary = testApi.formatLaunchFailureSummary(running);

    assert.ok(summary.includes("never executed the launch command"));
    assert.ok(summary.includes("4 resends over 61s"));
    assert.ok(summary.includes("%42"), "includes the surface id");
    assert.ok(summary.includes("/tmp/artifacts/launch.sh"), "includes the launch script path");
    assert.ok(summary.includes("pane was left open"));
    assert.ok(summary.includes("bash '/tmp/artifacts/launch.sh'"), "manual retry line");
  });

  it("formats a surface-gone launch failure without pane remediation", () => {
    const running = makeRunning({
      launchFailure: { resends: 1, elapsedMs: 4000, reason: "surface-gone" },
    });
    const summary = testApi.formatLaunchFailureSummary(running);

    assert.ok(summary.includes("pane disappeared"));
    assert.ok(summary.includes("%42"));
    assert.ok(!summary.includes("pane was left open"));
  });
});

describe("herdr mux selection", () => {
  it("prefers herdr over inherited outer multiplexer environments", () => {
    const available = new Set(["herdr", "cmux"]);
    assert.equal(__muxTest__.selectMuxBackend(null, (backend) => available.has(backend)), "herdr");
    assert.equal(__muxTest__.selectMuxBackend("cmux", (backend) => available.has(backend)), "cmux");
  });
});

describe("herdr.ts", () => {
  describe("isHerdrAvailable", () => {
    it("requires Herdr's explicit pane context", () => {
      const previousEnv = process.env.HERDR_ENV;
      const previousPane = process.env.HERDR_PANE_ID;
      process.env.HERDR_ENV = "1";
      delete process.env.HERDR_PANE_ID;
      try {
        assert.equal(isHerdrAvailable(), false);
      } finally {
        if (previousEnv === undefined) delete process.env.HERDR_ENV;
        else process.env.HERDR_ENV = previousEnv;
        if (previousPane === undefined) delete process.env.HERDR_PANE_ID;
        else process.env.HERDR_PANE_ID = previousPane;
      }
    });
  });

  describe("herdr response parsing", () => {
    it("extracts pane id from a pane split response", () => {
      const output = JSON.stringify({
        result: {
          pane: {
            pane_id: "w1:p3",
            tab_id: "w1:t2",
            workspace_id: "w1",
          },
        },
      });
      assert.equal(__herdrTest__.extractHerdrPaneId(output, "pane split"), "w1:p3");
    });

    it("extracts root pane id from a tab create response", () => {
      const output = JSON.stringify({
        result: {
          tab: { tab_id: "w1:t2" },
          root_pane: { pane_id: "w1:p2" },
        },
      });
      assert.equal(__herdrTest__.extractHerdrRootPaneId(output, "tab create"), "w1:p2");
    });

    it("throws on malformed herdr JSON", () => {
      assert.throws(
        () => __herdrTest__.extractHerdrPaneId("not json", "pane split"),
        /Unexpected herdr pane split output/,
      );
    });

    it("closes a new pane and rethrows when left/up placement fails", () => {
      const calls: string[][] = [];
      const failure = new Error("swap failed");
      const run = (args: string[]) => {
        calls.push(args);
        if (args[1] === "swap") throw failure;
        return "";
      };

      assert.throws(
        () => __herdrTest__.swapHerdrPane("w1:p2", "w1:p1", run),
        (error) => error === failure,
      );
      assert.deepEqual(calls, [
        ["pane", "swap", "--source-pane", "w1:p2", "--target-pane", "w1:p1"],
        ["pane", "close", "w1:p2"],
      ]);
    });
  });
});

describe("rex mux selection", () => {
  it("prefers rex over inherited outer multiplexer environments while honoring explicit overrides", () => {
    const available = new Set(["rex", "cmux", "tmux"]);
    assert.equal(__muxTest__.selectMuxBackend(null, (backend) => available.has(backend)), "rex");
    assert.equal(__muxTest__.selectMuxBackend("cmux", (backend) => available.has(backend)), "cmux");
    assert.equal(__muxTest__.selectMuxBackend("rex", (backend) => available.has(backend)), "rex");
  });

  it("keeps herdr ahead of rex when running inside nested herdr", () => {
    const available = new Set(["herdr", "rex"]);
    assert.equal(__muxTest__.selectMuxBackend(null, (backend) => available.has(backend)), "herdr");
    assert.equal(__muxTest__.selectMuxBackend("rex", (backend) => available.has(backend)), "rex");
  });
});

describe("rex.ts", () => {
  describe("resolveRexBinary and isRexAvailable", () => {
    it("resolves rex from REX_BIN_DIR even when the path contains spaces", () => {
      withTempDir((dir) => {
        const binDir = join(dir, "Rex Server.app", "Contents", "MacOS");
        mkdirSync(binDir, { recursive: true });
        const fakeRex = join(binDir, "rex");
        writeFileSync(fakeRex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

        const resolved = __rexTest__.resolveRexBinary({ REX_BIN_DIR: binDir }, () => false);
        assert.equal(resolved, fakeRex);
      });
    });

    it("falls back to PATH lookup when REX_BIN_DIR is missing or invalid", () => {
      assert.equal(__rexTest__.resolveRexBinary({ REX_BIN_DIR: "/nonexistent/rex/dir" }, () => true), "rex");
      assert.equal(__rexTest__.resolveRexBinary({}, () => false), null);
    });

    it("requires REX_BLOCK context for availability", () => {
      const previousBlock = process.env.REX_BLOCK;
      delete process.env.REX_BLOCK;
      try {
        assert.equal(isRexAvailable(), false);
      } finally {
        restoreEnvVar("REX_BLOCK", previousBlock);
      }
    });
  });

  describe("rex response parsing and helpers", () => {
    it("extracts the created block id from window new / split JSON", () => {
      const output = JSON.stringify({
        window_id: "window:01a23d6f-f31d-7509-adbb-45862b3e0f42",
        block_ids: ["block:01a23d6f-f2f4-7d56-8174-283290dbb38e"],
      });
      assert.equal(
        __rexTest__.extractRexCreatedBlockId(output, "window new"),
        "block:01a23d6f-f2f4-7d56-8174-283290dbb38e",
      );
    });

    it("throws on malformed or empty creation JSON", () => {
      assert.throws(
        () => __rexTest__.extractRexCreatedBlockId("not json", "split"),
        /Unexpected rex split output/,
      );
      assert.throws(
        () => __rexTest__.extractRexCreatedBlockId(JSON.stringify({ block_ids: [] }), "split"),
        /Unexpected rex split output/,
      );
    });

    it("extracts window_id from block inspect JSON", () => {
      const output = JSON.stringify({
        session_id: "session:1",
        block: {
          block_id: "block:1",
          window_id: "window:9",
        },
      });
      assert.equal(__rexTest__.extractRexWindowIdFromBlockInspect(output), "window:9");
    });

    it("extracts focused block id from window ls JSON", () => {
      const output = JSON.stringify({
        active_window_id: "window:2",
        windows: [
          { window_id: "window:1", focused_block_id: "block:a" },
          { window_id: "window:2", focused_block_id: "block:b" },
        ],
      });
      assert.equal(__rexTest__.extractRexFocusedBlockId(output), "block:b");
      assert.equal(__rexTest__.extractRexFocusedBlockId("invalid"), null);
    });

    it("extracts block layout rect recursively from nested window ls JSON", () => {
      const output = JSON.stringify({
        active_window_id: "window:1",
        windows: [
          {
            window_id: "window:1",
            layers: [
              {
                kind: "tiled",
                layout: {
                  rect: [0, 0, 1, 1],
                  children: [
                    { rect: [0, 0, 0.5, 1], block_id: "block:left" },
                    { rect: [0.5, 0, 0.5, 1], block_id: "block:right" },
                  ],
                },
              },
            ],
          },
        ],
      });
      assert.deepEqual(__rexTest__.extractRexBlockRect(output, "block:left"), {
        x: 0,
        y: 0,
        w: 0.5,
        h: 1,
      });
      assert.deepEqual(__rexTest__.extractRexBlockRect(output, "block:right"), {
        x: 0.5,
        y: 0,
        w: 0.5,
        h: 1,
      });
      assert.equal(__rexTest__.extractRexBlockRect(output, "block:missing"), null);
    });

    it("maps split directions to rex --split values", () => {
      assert.equal(__rexTest__.rexSplitDirection("left"), "left");
      assert.equal(__rexTest__.rexSplitDirection("right"), "right");
      assert.equal(__rexTest__.rexSplitDirection("up"), "above");
      assert.equal(__rexTest__.rexSplitDirection("down"), "below");
    });

    it("tails captured screen lines without dropping the last line for trailing newlines", () => {
      assert.equal(__rexTest__.tailCapturedLines("a\nb\nc\n", 2), "b\nc\n");
      assert.equal(__rexTest__.tailCapturedLines("a\nb\nc", 2), "b\nc");
      assert.equal(__rexTest__.tailCapturedLines("a\nb\n", 5), "a\nb\n");
    });

    it("parses rex block process RPC responses", () => {
      assert.deepEqual(
        __rexTest__.parseRexProcessInfo(
          JSON.stringify({
            last_exit: null,
            foreground: { pid: 123, user_id: 501, name: "zsh", argv0: "-zsh" },
          }),
        ),
        { foregroundCommand: "zsh", childExited: false, exitCode: null },
      );

      assert.deepEqual(
        __rexTest__.parseRexProcessInfo(
          JSON.stringify({
            last_exit: { exit_code: 130, error: "exit status 130" },
            foreground: null,
          }),
        ),
        {
          foregroundCommand: null,
          childExited: true,
          exitCode: 130,
          error: "exit status 130",
        },
      );
    });

    it("checks idle shell state from rex block process output", () => {
      const idleCheck = __rexTest__.createRexIdleShellCheck(
        "block:1",
        () => JSON.stringify({ last_exit: null, foreground: { name: "zsh" } }),
        isIdleShellCommand,
      );
      assert.equal(idleCheck(), true);

      const busyCheck = __rexTest__.createRexIdleShellCheck(
        "block:1",
        () => JSON.stringify({ last_exit: null, foreground: { name: "node" } }),
        isIdleShellCommand,
      );
      assert.equal(busyCheck(), false);

      const goneCheck = __rexTest__.createRexIdleShellCheck(
        "block:1",
        () => {
          throw new Error("block not found");
        },
        isIdleShellCommand,
      );
      assert.equal(goneCheck(), true, "gone block should allow resend to surface surface-gone");
    });

    it("distinguishes deleted blocks from transient server failures", async () => {
      assert.equal(
        await __rexTest__.checkRexBlockMissingWithRunner("block:1", async (args) => {
          if (args[0] === "block" && args[1] === "inspect") return JSON.stringify({ block: { block_id: "block:1" } });
          throw new Error("unexpected");
        }),
        false,
      );

      assert.equal(
        await __rexTest__.checkRexBlockMissingWithRunner("block:1", async (args) => {
          if (args[0] === "block" && args[1] === "inspect") throw new Error("block not found");
          if (args[0] === "block" && args[1] === "ls") return JSON.stringify({ blocks: [] });
          throw new Error("unexpected");
        }),
        true,
      );

      assert.equal(
        await __rexTest__.checkRexBlockMissingWithRunner("block:1", async () => {
          throw new Error("connection refused");
        }),
        false,
      );
    });
  });
});

describe("pollForExit closed-surface detection (cmux.ts)", () => {
  it("returns reason=closed after consecutive missing-surface confirmations", async () => {
    let reads = 0;
    let missingChecks = 0;
    const result = await __pollForExitTest__.pollForExitWithHooks(
      "block:gone",
      new AbortController().signal,
      {
        interval: 1,
        readScreenAsync: async () => {
          reads += 1;
          throw new Error("block not found");
        },
        isSurfaceMissingAsync: async () => {
          missingChecks += 1;
          return true;
        },
      },
    );

    assert.deepEqual(result, { reason: "closed", exitCode: 1 });
    assert.equal(reads, 2);
    assert.equal(missingChecks, 2);
  });

  it("resets missing count when a transient error recovers", async () => {
    let reads = 0;
    const result = await __pollForExitTest__.pollForExitWithHooks(
      "block:transient",
      new AbortController().signal,
      {
        interval: 1,
        readScreenAsync: async () => {
          reads += 1;
          if (reads === 1) throw new Error("temporary hiccup");
          return "__SUBAGENT_DONE_0__";
        },
        isSurfaceMissingAsync: async () => true,
      },
    );

    assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
    assert.equal(reads, 2);
  });
});

describe("OSC 7501 Program Status Protocol (osc7501.ts)", () => {
  it("formats spec-compliant OSC 7501 sequences with Base64 title and msg", () => {
    const seq = formatOsc7501({
      state: "working",
      app: "pi",
      title: "Scout: Auth",
      msg: "running bash",
    });
    const expectedTitle = Buffer.from("Scout: Auth", "utf8").toString("base64");
    const expectedMsg = Buffer.from("running bash", "utf8").toString("base64");
    assert.equal(seq, `\x1b]7501;state=working:app=pi:title=${expectedTitle}:msg=${expectedMsg}\x1b\\`);
  });

  it("emits kind only for blocked states and omits it otherwise", () => {
    const blocked = formatOsc7501({ state: "blocked", kind: "question", app: "pi", msg: "Need approval" });
    assert.match(blocked, /^\x1b\]7501;state=blocked:kind=question:app=pi:msg=/);

    const working = formatOsc7501({ state: "working", kind: "question", app: "pi", msg: "Busy" });
    assert.doesNotMatch(working, /kind=/);
  });

  it("strips control characters, sanitizes app, and stays within the 4096-byte hard limit", () => {
    const seq = formatOsc7501({
      state: "error",
      app: "pi agent!@#",
      title: "Line1\nLine2\t\x1b[31m",
      msg: "A".repeat(4000) + "\r\n\x7f",
    });
    assert.ok(Buffer.byteLength(seq, "utf8") <= 4096);
    assert.match(seq, /app=piagent:/);

    const titleMatch = seq.match(/title=([A-Za-z0-9+/=]+)/);
    const msgMatch = seq.match(/msg=([A-Za-z0-9+/=]+)/);
    assert.ok(titleMatch && msgMatch);
    const decodedTitle = Buffer.from(titleMatch[1], "base64").toString("utf8");
    const decodedMsg = Buffer.from(msgMatch[1], "base64").toString("utf8");
    assert.doesNotMatch(decodedTitle, /[\x00-\x1f\x7f\x80-\x9f]/);
    assert.doesNotMatch(decodedMsg, /[\x00-\x1f\x7f\x80-\x9f]/);
    assert.ok(Buffer.byteLength(decodedMsg, "utf8") <= 2048);
  });

  it("formats clear without extra fields", () => {
    assert.equal(formatOsc7501({ state: "clear" }), "\x1b]7501;state=clear\x1b\\");
  });

  it("only enables emission on a TTY when Rex or explicit opt-in is active", () => {
    assert.equal(shouldEmitOsc7501({ REX_BLOCK: "block:1" }, { isTTY: true }), true);
    assert.equal(shouldEmitOsc7501({ REX_BLOCK: "block:1" }, { isTTY: false }), false);
    assert.equal(shouldEmitOsc7501({ REX_BLOCK: "block:1", PI_SUBAGENT_OSC_STATUS: "0" }, { isTTY: true }), false);
    assert.equal(shouldEmitOsc7501({ PI_SUBAGENT_OSC_STATUS: "1" }, { isTTY: true }), true);
    assert.equal(shouldEmitOsc7501({ PI_SUBAGENT_OSC_STATUS: "1" }, { isTTY: false }), false);
    assert.equal(shouldEmitOsc7501({}, { isTTY: true }), false);
  });

  it("deduplicates identical consecutive reports", () => {
    const writes: string[] = [];
    const reporter = createOsc7501Reporter({
      enabled: true,
      app: "pi",
      title: "Worker",
      write: (chunk) => {
        writes.push(chunk);
      },
    });
    reporter.report({ state: "working", msg: "thinking" });
    reporter.report({ state: "working", msg: "thinking" });
    reporter.report({ state: "working", msg: "running bash" });
    reporter.clear();
    reporter.clear();

    assert.equal(writes.length, 3);
    assert.equal(writes[2], "\x1b]7501;state=clear\x1b\\");
  });

  it("emits OSC 7501 transitions across subagent-done.ts lifecycle events", async () => {
    const dir = createTestDir();
    const sessionFile = join(dir, "child.jsonl");
    const savedSession = process.env.PI_SUBAGENT_SESSION;
    const savedAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
    const savedMode = process.env.PI_SUBAGENT_COMPLETION_MODE;
    const savedName = process.env.PI_SUBAGENT_NAME;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "0";
    process.env.PI_SUBAGENT_COMPLETION_MODE = "task";
    process.env.PI_SUBAGENT_NAME = "Worker";

    const writes: string[] = [];
    const mock = createMockExtensionApi();
    const ctx = {
      shutdown() {},
      hasPendingMessages: () => false,
      ui: { setWidget() {} },
    };

    try {
      __subagentDoneTest__.registerSubagentDone(mock.api, {
        oscReporter: createOsc7501Reporter({
          enabled: true,
          app: "pi",
          title: "Worker",
          write: (chunk) => writes.push(chunk),
        }),
      });
      const fire = async (event: string, data: any = {}) => {
        for (const handler of mock.registeredEvents.get(event) ?? []) await handler(data, ctx);
      };
      const tool = (name: string) => mock.registeredTools.find((t) => t.name === name)!;

      await fire("session_start");
      await fire("agent_start");
      await fire("tool_execution_start", { toolCallId: "t1", toolName: "bash" });
      await fire("tool_execution_end", { toolCallId: "t1", toolName: "bash" });
      await tool("subagent_wait").execute("w1", { reason: "Waiting on user confirmation" }, undefined, undefined, ctx);
      await fire("agent_end", { messages: [{ role: "assistant", stopReason: "toolUse" }] });
      await fire("agent_start");
      await tool("subagent_done").execute("d1", { summary: "All checks passed." }, undefined, undefined, ctx);
      await fire("session_shutdown", { reason: "quit" });

      assert.match(writes[0], /state=idle:/);
      assert.match(writes[1], /state=working:/);
      assert.match(writes[2], /state=working:/);
      assert.ok(Buffer.from(writes[2].match(/msg=([A-Za-z0-9+/=]+)/)![1], "base64").toString("utf8").includes("bash"));
      assert.match(writes[3], /state=working:/);
      assert.match(writes[4], /state=blocked:kind=question:/);
      assert.match(writes[5], /state=working:/);
      assert.match(writes[6], /state=done:/);
      assert.equal(writes.length, 7, "done status should persist on shutdown instead of being cleared");
    } finally {
      restoreEnvVar("PI_SUBAGENT_SESSION", savedSession);
      restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", savedAutoExit);
      restoreEnvVar("PI_SUBAGENT_COMPLETION_MODE", savedMode);
      restoreEnvVar("PI_SUBAGENT_NAME", savedName);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits error/blocked on provider errors and caller_ping, and clears non-terminal state on quit", async () => {
    const dir = createTestDir();
    const sessionFile = join(dir, "child.jsonl");
    const savedSession = process.env.PI_SUBAGENT_SESSION;
    const savedAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
    const savedMode = process.env.PI_SUBAGENT_COMPLETION_MODE;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "0";
    process.env.PI_SUBAGENT_COMPLETION_MODE = "task";

    const writes: string[] = [];
    const mock = createMockExtensionApi();
    const ctx = {
      shutdown() {},
      hasPendingMessages: () => false,
      ui: { setWidget() {} },
    };

    try {
      __subagentDoneTest__.registerSubagentDone(mock.api, {
        oscReporter: createOsc7501Reporter({
          enabled: true,
          app: "pi",
          title: "Scout",
          write: (chunk) => writes.push(chunk),
        }),
      });
      const fire = async (event: string, data: any = {}) => {
        for (const handler of mock.registeredEvents.get(event) ?? []) await handler(data, ctx);
      };
      const tool = (name: string) => mock.registeredTools.find((t) => t.name === name)!;

      await fire("agent_start");
      await fire("agent_end", {
        messages: [{ role: "assistant", stopReason: "error", errorMessage: "Overloaded 529" }],
      });
      await fire("agent_start");
      await fire("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
      await fire("session_shutdown", { reason: "quit" });
      await tool("caller_ping").execute("p1", { message: "Need API key" }, undefined, undefined, ctx);

      assert.match(writes[0], /state=working:/);
      assert.match(writes[1], /state=error:/);
      assert.ok(Buffer.from(writes[1].match(/msg=([A-Za-z0-9+/=]+)/)![1], "base64").toString("utf8").includes("Overloaded 529"));
      assert.match(writes[2], /state=working:/);
      assert.match(writes[3], /state=idle:/);
      assert.equal(writes[4], "\x1b]7501;state=clear\x1b\\");
      assert.match(writes[5], /state=blocked:kind=question:/);
    } finally {
      restoreEnvVar("PI_SUBAGENT_SESSION", savedSession);
      restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", savedAutoExit);
      restoreEnvVar("PI_SUBAGENT_COMPLETION_MODE", savedMode);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
