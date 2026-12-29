import { describe, expect, test } from "bun:test";
import { SESSION_COMPACTION_PROTOCOL } from "@dougbot/adapters";
import {
  BRAIN_CAPABILITIES,
  BRAIN_KINDS,
  type BrainCapabilities,
  type BrainKind,
  capabilitiesOf,
  compactionModeOf,
  UNKNOWN_BRAIN_CAPABILITIES,
} from "../src";
import { taskEffort } from "../src/brains/task-effort";

const CAPABILITY_KEYS: readonly (keyof BrainCapabilities)[] = [
  "nativeSubagents",
  "dynamicMcpListChanged",
  "liveModelSetter",
  "liveEffortSetter",
  "nativeInterrupt",
  "nativeSteer",
  "reportsCompaction",
  "compactionMode",
  "adaptiveThinking",
  "subagentStartHook",
  "supportsWorktree",
];

describe("brain capability registry", () => {
  test("covers every BrainKind exhaustively with all required capability fields", () => {
    expect(Object.keys(BRAIN_CAPABILITIES).sort()).toEqual([...BRAIN_KINDS].sort());
    for (const kind of BRAIN_KINDS) {
      const caps = capabilitiesOf(kind);
      expect(caps).toBe(BRAIN_CAPABILITIES[kind]);
      expect(Object.keys(caps).sort()).toEqual([...CAPABILITY_KEYS].sort());
    }
  });

  test("declares accurate capabilities for each provider", () => {
    expect(capabilitiesOf("claude_code")).toEqual({
      nativeSubagents: true,
      dynamicMcpListChanged: true,
      liveModelSetter: true,
      liveEffortSetter: true,
      nativeInterrupt: true,
      nativeSteer: true,
      reportsCompaction: true,
      compactionMode: "native",
      adaptiveThinking: true,
      subagentStartHook: true,
      supportsWorktree: true,
    });
    expect(capabilitiesOf("codex")).toEqual({
      nativeSubagents: false,
      dynamicMcpListChanged: false,
      liveModelSetter: true,
      liveEffortSetter: true,
      nativeInterrupt: true,
      nativeSteer: true,
      reportsCompaction: true,
      compactionMode: "events",
      adaptiveThinking: false,
      subagentStartHook: false,
      supportsWorktree: true,
    });
    expect(capabilitiesOf("antigravity")).toMatchObject({
      liveEffortSetter: false,
      nativeInterrupt: true,
      nativeSteer: true,
      reportsCompaction: false,
      compactionMode: "handoff",
      supportsWorktree: true,
    });
    expect(capabilitiesOf("opencode")).toMatchObject({
      nativeSubagents: true,
      liveEffortSetter: false,
      nativeInterrupt: true,
      nativeSteer: true,
      reportsCompaction: false,
      compactionMode: "unsupported",
      supportsWorktree: true,
    });
    for (const oneShot of ["cursor", "grok", "devin"] as const) {
      expect(capabilitiesOf(oneShot)).toMatchObject({
        nativeSubagents: false,
        liveModelSetter: false,
        liveEffortSetter: false,
        nativeInterrupt: false,
        nativeSteer: false,
        reportsCompaction: false,
        compactionMode: "unsupported",
        supportsWorktree: true,
      });
    }
    expect(capabilitiesOf("model")).toEqual({
      nativeSubagents: false,
      dynamicMcpListChanged: false,
      liveModelSetter: true,
      liveEffortSetter: false,
      nativeInterrupt: false,
      nativeSteer: false,
      reportsCompaction: false,
      compactionMode: "unsupported",
      adaptiveThinking: true,
      subagentStartHook: false,
      supportsWorktree: false,
    });
  });

  test("falls back safely for unknown persisted provider names", () => {
    expect(capabilitiesOf("unknown_provider")).toBe(UNKNOWN_BRAIN_CAPABILITIES);
    expect(capabilitiesOf("__proto__")).toBe(UNKNOWN_BRAIN_CAPABILITIES);
    expect(capabilitiesOf("toString")).toBe(UNKNOWN_BRAIN_CAPABILITIES);
  });

  test("taskEffort follows capabilitiesOf(kind).liveEffortSetter and adaptiveThinking", () => {
    const carefulTask = { message: "deploy migration to production", light: false };
    const lightTask = { message: "oi", light: true };

    // Live effort providers scale per-turn effort dynamically.
    expect(taskEffort("claude_code", false, lightTask)).toEqual({ effort: "low", reason: "short answer" });
    expect(taskEffort("claude_code", false, carefulTask)).toEqual({ effort: "high", reason: "requires verification" });
    expect(taskEffort("claude_code", false)).toEqual({ effort: "medium", reason: "plan default" });
    expect(taskEffort("codex", false, lightTask)).toEqual({ effort: "low", reason: "short answer" });
    expect(taskEffort("codex", false, carefulTask)).toEqual({ effort: "high", reason: "requires verification" });
    expect(taskEffort("codex", false)).toEqual({ effort: "high", reason: "plan default" });

    // Providers without liveEffortSetter stay on plan default regardless of task signals.
    const staticKinds: BrainKind[] = ["antigravity", "opencode", "cursor", "grok", "devin", "model"];
    for (const kind of staticKinds) {
      expect(capabilitiesOf(kind).liveEffortSetter).toBe(false);
      expect(taskEffort(kind, false, lightTask)).toEqual({ effort: "high", reason: "plan default" });
      expect(taskEffort(kind, false, carefulTask)).toEqual({ effort: "high", reason: "plan default" });
    }
  });

  test("compactionModeOf delegates to capabilitiesOf(kind) and gates events mode by protocol", () => {
    for (const kind of BRAIN_KINDS) {
      const declared = capabilitiesOf(kind).compactionMode;
      expect(compactionModeOf(kind, SESSION_COMPACTION_PROTOCOL)).toBe(declared);
      if (declared === "events") {
        expect(compactionModeOf(kind, SESSION_COMPACTION_PROTOCOL - 1)).toBe("unsupported");
        expect(compactionModeOf(kind, null)).toBe("unsupported");
      } else {
        expect(compactionModeOf(kind, 1)).toBe(declared);
      }
    }
  });
});
