import type { BrainEffort } from "@dougbot/adapters/machine-protocol";
import type { BrainKind } from "../brains/types";

export interface OrchestratorTarget {
  accountId?: string;
  brain?: BrainKind;
  model?: string;
  effort?: BrainEffort;
}
export const DELEGATION_ROLES = ["implementation", "research", "review", "test", "design", "general"] as const;
export type DelegationRole = (typeof DELEGATION_ROLES)[number];
export type DelegationIsolation = "shared" | "worktree";
export type DelegationMode = "async" | "wait";

export interface DelegateTaskInput {
  task: string;
  agent?: string;
  target?: OrchestratorTarget;
  role?: DelegationRole;
  isolation?: DelegationIsolation;
  mode?: DelegationMode;
  timeoutMs?: number;
}

export interface DelegationMetadata {
  target: OrchestratorTarget;
  role: DelegationRole;
  isolation: DelegationIsolation;
  mode: DelegationMode;
}

export interface DelegatedTaskSnapshot extends DelegationMetadata {
  taskId: string;
  runId: string;
  agentId: string;
  workState: "queued" | "working" | "waiting_input" | "waiting_approval" | "completed" | "failed" | "canceled";
  summary: string | null;
  pendingQuestion: boolean;
  pendingApproval: boolean;
  artifactIds: string[];
}
