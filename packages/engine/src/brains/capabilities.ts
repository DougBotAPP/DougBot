import type { BrainKind } from "./types";

/**
 * Provider ownership strategy for pre-turn context compaction (docs/adr/doug-0093-stable-cli-session.md §5,
 * docs/adr/doug-0254-capability-driven-providers-and-clean-turn-end.md).
 */
export type BrainCompactionMode = "native" | "events" | "handoff" | "unsupported";

/**
 * Declared runtime capabilities for each brain provider (docs/adr/doug-0254-capability-driven-providers-and-clean-turn-end.md).
 * Engine modules inspect this registry instead of repeating hardcoded provider-name checks.
 */
export interface BrainCapabilities {
  /** Provider can delegate work to native subagents inside a turn (e.g., Claude `Agent` tool, OpenCode subagents). */
  nativeSubagents: boolean;
  /** Provider reacts to live MCP `notifications/tools/list_changed` updates mid-session. */
  dynamicMcpListChanged: boolean;
  /** Model can change between turns without restarting the provider process. */
  liveModelSetter: boolean;
  /** Per-turn reasoning effort can change live without restarting a CLI process. */
  liveEffortSetter: boolean;
  /** Active turn can be interrupted natively while preserving the session process. */
  nativeInterrupt: boolean;
  /** Provider accepts live mid-turn steering messages (`brain.steer`). */
  nativeSteer: boolean;
  /** Runner reports compaction events (`brain.compaction`), so earlier context updates remain valid until compacted. */
  reportsCompaction: boolean;
  /** How pre-turn context compaction is handled for this provider. */
  compactionMode: BrainCompactionMode;
  /** Provider supports adaptive thinking budgets (e.g., Claude adaptive thinking). */
  adaptiveThinking: boolean;
  /** Runner can inject guidance on native `SubagentStart` control callbacks. */
  subagentStartHook: boolean;
  /** Provider operates in local git worktrees on a paired computer. */
  supportsWorktree: boolean;
}

/**
 * Exhaustive capability matrix for every `BrainKind`. Keep keys aligned with `BRAIN_KINDS` in `brains/types.ts`.
 */
export const BRAIN_CAPABILITIES: Readonly<Record<BrainKind, Readonly<BrainCapabilities>>> = Object.freeze({
  claude_code: Object.freeze({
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
  }),
  codex: Object.freeze({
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
  }),
  antigravity: Object.freeze({
    nativeSubagents: false,
    dynamicMcpListChanged: false,
    liveModelSetter: false,
    liveEffortSetter: false,
    nativeInterrupt: true,
    nativeSteer: true,
    reportsCompaction: false,
    compactionMode: "handoff",
    adaptiveThinking: false,
    subagentStartHook: false,
    supportsWorktree: true,
  }),
  opencode: Object.freeze({
    nativeSubagents: true,
    dynamicMcpListChanged: false,
    liveModelSetter: false,
    liveEffortSetter: false,
    nativeInterrupt: true,
    nativeSteer: true,
    reportsCompaction: false,
    compactionMode: "unsupported",
    adaptiveThinking: false,
    subagentStartHook: false,
    supportsWorktree: true,
  }),
  cursor: Object.freeze({
    nativeSubagents: false,
    dynamicMcpListChanged: false,
    liveModelSetter: false,
    liveEffortSetter: false,
    nativeInterrupt: false,
    nativeSteer: false,
    reportsCompaction: false,
    compactionMode: "unsupported",
    adaptiveThinking: false,
    subagentStartHook: false,
    supportsWorktree: true,
  }),
  grok: Object.freeze({
    nativeSubagents: false,
    dynamicMcpListChanged: false,
    liveModelSetter: false,
    liveEffortSetter: false,
    nativeInterrupt: false,
    nativeSteer: false,
    reportsCompaction: false,
    compactionMode: "unsupported",
    adaptiveThinking: false,
    subagentStartHook: false,
    supportsWorktree: true,
  }),
  devin: Object.freeze({
    nativeSubagents: false,
    dynamicMcpListChanged: false,
    liveModelSetter: false,
    liveEffortSetter: false,
    nativeInterrupt: false,
    nativeSteer: false,
    reportsCompaction: false,
    compactionMode: "unsupported",
    adaptiveThinking: false,
    subagentStartHook: false,
    supportsWorktree: true,
  }),
  model: Object.freeze({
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
  }),
});

/** Safe conservative fallback when a stored provider identifier is not a known `BrainKind`. */
export const UNKNOWN_BRAIN_CAPABILITIES: Readonly<BrainCapabilities> = Object.freeze({
  nativeSubagents: false,
  dynamicMcpListChanged: false,
  liveModelSetter: false,
  liveEffortSetter: false,
  nativeInterrupt: false,
  nativeSteer: false,
  reportsCompaction: false,
  compactionMode: "unsupported",
  adaptiveThinking: false,
  subagentStartHook: false,
  supportsWorktree: false,
});

/** Returns the declared capability profile for `kind` (falling back safely for unknown persisted strings). */
export function capabilitiesOf(kind: BrainKind | (string & {})): Readonly<BrainCapabilities> {
  return Object.hasOwn(BRAIN_CAPABILITIES, kind) ? BRAIN_CAPABILITIES[kind as BrainKind] : UNKNOWN_BRAIN_CAPABILITIES;
}
