import { and, type Database, eq, isNull, schema, sql } from "@dougbot/db";
import { requireChannelAccess } from "../channels";
import { NotFoundError, ValidationError } from "../errors";
import type { Judge } from "../judge";
import { getMessage } from "../messages";
import { namesAnEntity } from "../separate-operation";
import { checkPermissionText, insertContextItem, normalizeSubject } from "./items";

const { channels, contextItems } = schema;

/**
 * "Faça assim daqui pra frente": a person's correction of an agent's written work, kept as one of the rules people
 * gave that agent (`rulesForRun`, ADR 0120), either for this conversation alone or for one kind of work everywhere.
 * "Só agora" stores nothing: the apps only send the correction. A rule holds in the runs of the person who gave it
 * (and of whoever decides the agent's approvals), as every rule people give.
 */
export const STANDING_SCOPES = ["conversation", "work"] as const;
export type StandingScope = (typeof STANDING_SCOPES)[number];

/** The kinds of work a correction can hold for, as the apps' `WORK_KINDS`. */
export const STANDING_WORK = ["caption", "email", "message", "post", "script"] as const;
export type StandingWork = (typeof STANDING_WORK)[number];

/** How the rule names the work, for the agent's prompt (English, as every prompt). */
const WORK_PROMPT: Record<StandingWork, string> = {
  caption: "captions",
  email: "e-mails",
  message: "messages (chat, WhatsApp, DMs)",
  post: "posts",
  script: "scripts",
};

/**
 * Why a correction asked for every piece of work was kept in its conversation instead: the conversation is isolated
 * (docs/adr/doug-0097-channel-lead-and-context.md: what is learned there never leaves it), or the correction names a
 * client, company, project or brand (`namesAnEntity`: what is about one stays where it is).
 */
export type KeptHere = "isolated" | "names_entity";

const excerpt = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t).replace(/\s+/g, " ").trim();

export async function rememberCorrection(
  deps: { db: Database; judge?: Judge },
  userId: string,
  orgId: string,
  messageId: string,
  input: { body: string; scope: StandingScope; work?: StandingWork | null },
): Promise<{ ruleId: string; scope: StandingScope; work: StandingWork | null; keptHere: KeptHere | null }> {
  const { db } = deps;
  const message = await getMessage(db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(db, userId, orgId, message.channelId);
  const agentId = message.authorType === "agent" ? message.authorAgentId : null;
  if (!agentId) throw new ValidationError("Only agent replies can be corrected");
  const text = input.body.trim();
  if (!text) throw new ValidationError("The correction is empty");
  if (input.scope === "work" && !input.work)
    throw new ValidationError("Say which kind of work the correction is for", "copy_craft.work_missing");
  // A rule's words are read as that person's approval: a correction never grants anything.
  const [, channelRows] = await Promise.all([
    checkPermissionText(deps.judge, orgId, text),
    input.scope === "work"
      ? db
          .select({ isolated: channels.isolated })
          .from(channels)
          .where(and(eq(channels.orgId, orgId), eq(channels.id, message.channelId)))
          .limit(1)
      : Promise.resolve([]),
  ]);
  const channel = channelRows[0];
  const keptHere: KeptHere | null =
    input.scope !== "work" ? null : channel?.isolated ? "isolated" : namesAnEntity(text) ? "names_entity" : null;
  const scope: StandingScope = keptHere ? "conversation" : input.scope;
  const work = input.scope === "work" ? (input.work ?? null) : null;
  const said = excerpt(text, 500);
  const direction =
    scope === "conversation"
      ? `From now on in this conversation${work ? `, in ${WORK_PROMPT[work]}` : ""}: ${said}`
      : // Nothing of the conversation goes with it: only the person's own words and the kind of work.
        `From now on, whenever you write ${WORK_PROMPT[work as StandingWork]}: ${said}`;
  const quote = " (a person's correction of your reply ";
  const content = scope === "conversation" ? `${direction}${quote}"${excerpt(message.body, 120)}")` : direction;
  const channelIds = scope === "conversation" ? [message.channelId] : [];
  const subjectKey = normalizeSubject(`correction ${scope} ${work ?? ""} ${text}`.slice(0, 120));
  return db.transaction(async (tx) => {
    // The same correction kept twice (a second tap, both apps) is the one rule.
    const [same] = await tx
      .select({ id: contextItems.id })
      .from(contextItems)
      .where(
        and(
          eq(contextItems.orgId, orgId),
          eq(contextItems.agentId, agentId),
          eq(contextItems.kind, "rule"),
          eq(contextItems.status, "active"),
          eq(contextItems.createdById, userId),
          eq(contextItems.subjectKey, subjectKey),
          // Normalized subjects lose word order and the end of long corrections.
          scope === "conversation"
            ? sql`starts_with(${contextItems.content}, ${direction + quote})`
            : eq(contextItems.content, content),
          eq(contextItems.channelIds, channelIds),
          isNull(contextItems.supersededBy),
        ),
      )
      .limit(1);
    if (same) return { ruleId: same.id, scope, work, keptHere };
    const item = await insertContextItem(tx, {
      orgId,
      kind: "rule",
      scopeType: scope === "conversation" ? "channel" : "agent",
      scopeId: scope === "conversation" ? message.channelId : agentId,
      agentId,
      subject: subjectKey,
      title: excerpt(text, 120),
      content,
      sourceIds: [message.id],
      channelIds,
      // A conversation's rule is its business; a kind of work is the agent's craft.
      reach: scope === "conversation" ? "here" : null,
      trust: "high",
      evidence: [{ type: "human", ref: `${message.id}:${userId}`, at: new Date().toISOString() }],
      confidence: 0.95,
      userControlled: true,
      createdByKind: "person",
      createdById: userId,
    });
    return { ruleId: item.id, scope, work, keptHere };
  });
}
