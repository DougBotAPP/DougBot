/**
 * What an agent did. Covered: issues (created, fields changed, assigned),
 * memory (saved, changed, forgotten), routines (created, changed, deleted), an agent
 * added to a channel, a channel created, wiki pages (created, edited), threads
 * (renamed, closed). Merge, deploy, rollback, anything that leaves the organization
 * and deletes that can't be restored keep asking (approvals). A merge in a repository the agent merges in without
 * asking only has its receipt (`final`: nothing undoes it). The API's enum is this list.
 */
export const AGENT_ACTION_KINDS = [
  "issue.created",
  "issue.updated",
  "issue.assigned",
  "memory.saved",
  "memory.updated",
  "memory.forgotten",
  /** A strategy put in force (docs/adr/doug-0173-strategy-in-force.md): `params.change` is the swap its card draws. */
  "strategy.changed",
  "routine.created",
  "routine.updated",
  "routine.deleted",
  "channel.agent_added",
  "channel.created",
  "wiki.page_created",
  "wiki.page_edited",
  "thread.renamed",
  "thread.closed",
  "skill.created",
  "skill.updated",
  /** A teammate's settings changed from the right hand's card (ADR 0137): by the person who clicked, not by an agent. */
  "agent.settings_changed",
  "pr.merged",
  /** A change from the right hand's catalog (`workspace-actions.ts`, `params.action` says which), at once or from its card. */
  "workspace.changed",
] as const;
export type AgentActionKind = (typeof AGENT_ACTION_KINDS)[number];

export const AGENT_ACTION_TARGET_TYPES = [
  "issue",
  "memory",
  "routine",
  "channel",
  "wiki_page",
  "thread",
  "skill",
  "agent",
  "repository",
  "role",
  "person",
  "workspace",
] as const;
export type AgentActionTargetType = (typeof AGENT_ACTION_TARGET_TYPES)[number];

/** What the change was made to, with enough to label it ("#23 · Prompt…"). */
export interface AgentActionTarget {
  type: AgentActionTargetType;
  id: string;
  /** Issues. */
  number?: number;
  /** Issue, routine, wiki page or thread title; channel name (without `#`); skill name. */
  title?: string;
  /** Wiki pages. */
  slug?: string;
}

/** One receipt, as the app shows it under the agent's message. */
export interface ActionReceipt<Params> {
  id: string;
  kind: AgentActionKind;
  agentId: string;
  /** The message that carries it (null until the reply is posted). */
  messageId: string | null;
  /** The person the agent worked for: they, admins and the agent's owner may undo. */
  requestedByUserId: string | null;
  target: AgentActionTarget;
  params: Params;
  createdAt: string;
  /** Desfazer (or Refazer, once undone) works until then. */
  undoableUntil: string;
  /** Set while undone (Refazer clears it). */
  undoneAt: string | null;
  undoneByUserId: string | null;
  redoneAt: string | null;
}
