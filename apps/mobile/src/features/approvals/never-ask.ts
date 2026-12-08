/**
 * "Nunca perguntar" says why (docs/adr/doug-0152-auditable-ai-governance.md, part 2): the server refuses it without a
 * written reason when none is stored. The server's own limit (`NEVER_ASK_REASON_MAX` in the engine).
 */
export const NEVER_ASK_REASON_MAX = 1000;

/**
 * Whether choosing `level` must ask for the reason first: "never" for every agent (the workspace's level lands on
 * agents with none), or for one agent with none written yet (`neverAskReasonSet`; an older server doesn't say, and
 * nothing is asked).
 */
export const needsNeverAskReason = (
  level: string | null | undefined,
  target: { everyAgent: true } | { neverAskReasonSet?: boolean | undefined },
) => level === "never" && ("everyAgent" in target ? true : target.neverAskReasonSet === false);
