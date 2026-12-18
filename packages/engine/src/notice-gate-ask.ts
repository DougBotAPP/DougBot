import type { PubSub } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, isNull, schema, sql } from "@dougbot/db";
import { parseBlockSpec } from "@dougbot/ui/blocks/spec";
import { type ArtifactDeps, createConversationArtifact } from "./artifacts";
import { publishMessageCreated } from "./events";
import { insertMessage, messageView } from "./messages";
import {
  ASK_ROUTE_MS,
  type AskState,
  type GateCategory,
  LOWERABLE_CATEGORIES,
  readGatePrefs,
  settleAsks,
  writeGatePrefs,
} from "./notice-gate";
import { personLocale } from "./requester";
import { rightHandId } from "./right-hand";

const { agents, channels, blockActions } = schema;

/**
 * The one question about a category (docs/adr/doug-0204-notice-gatekeeper.md §5): after three of its notices in a row
 * with no reaction, the next conversation the person opens with the agent that sent them asks, as a card that rings
 * nothing: keep telling me, or only in the summary. When that agent is gone, or the person hasn't opened its
 * conversation in `ASK_ROUTE_MS`, their conversation with the right hand asks instead. Its buttons are `notice_keep`
 * and `notice_less` (`runBlockAct`); left unanswered for a day, or never asked in `ASK_PENDING_MS`, the category goes
 * to the summary.
 */

/** "Menos disso"'s block action, beside every "Agora não" of a gated card: its category to the summary. */
export const LESS_ACT = "less";
export const LESS_KIND = "notice_less";
export const KEEP_KIND = "notice_keep";
/** Where a message says it is the gatekeeper's question: `{ category }`. */
export const GATE_ASK_META = "noticeGateAsk";

type Lang = "pt" | "en";
const langOf = (locale: string): Lang => (locale.toLowerCase().startsWith("pt") ? "pt" : "en");

/** What each category is, in the person's words. */
const WHAT: Record<GateCategory, Record<Lang, string>> = {
  check_in: { pt: "perguntas que ficaram em aberto", en: "questions left open" },
  sector_card: { pt: "novidades dos setores", en: "news from your sectors" },
  ronda: { pt: "o que eu vejo nas minhas rondas", en: "what I see on my rounds" },
  learned_offer: { pt: "ofertas de fazer algo sempre", en: "offers to make something recurring" },
  media: { pt: "GIFs depois das respostas", en: "GIFs after my answers" },
  proposal: { pt: "sugestões do que fazer", en: "suggestions of what to do" },
  team_watch: { pt: "algo travando a equipe", en: "something holding the team up" },
  team_card: { pt: "os cartões da equipe", en: "the team's cards" },
  routine_alert: { pt: "alertas de rotinas de outras pessoas", en: "alerts from other people's routines" },
  digest: { pt: "o resumo do dia", en: "the day's summary" },
  held_push: { pt: "avisos", en: "notices" },
};

/** "Menos disso" as a button: its words. */
export const lessLabel = (lang: Lang) => (lang === "pt" ? "Menos disso" : "Less of this");

/** The question, in the person's words; `forOthers` when the right hand asks about another agent's notices. */
export function askText(category: GateCategory, lang: Lang, forOthers = false): string {
  const what = WHAT[category][lang];
  if (forOthers)
    return lang === "pt"
      ? `Você recebeu avisos de ${what} três vezes seguidas e não respondeu nenhum. Quer continuar recebendo na hora, ou só no resumo do dia?`
      : `You were told about ${what} three times in a row and didn't answer any. Keep getting them right away, or only in the day's summary?`;
  return lang === "pt"
    ? `Te avisei de ${what} três vezes seguidas e não tive resposta. Quer que eu continue avisando na hora, ou só no resumo do dia?`
    : `I told you about ${what} three times in a row and heard nothing back. Should I keep telling you right away, or only in the day's summary?`;
}

/** The question's buttons, then a line saying what became of it. */
export function askSpec(lang: Lang): { parts: Record<string, unknown>[] } {
  return {
    parts: [
      {
        type: "actions",
        align: "start",
        when: "!_acted.keep && !_acted.less",
        buttons: [
          { label: lang === "pt" ? "Continuar avisando" : "Keep telling me", act: "keep", primary: true },
          { label: lang === "pt" ? "Só no resumo" : "Only in the summary", act: LESS_ACT },
        ],
      },
      {
        type: "note",
        when: "_acted.keep",
        text: lang === "pt" ? "Combinado, continuo avisando." : "Okay, I'll keep telling you.",
      },
      {
        type: "note",
        when: `_acted.${LESS_ACT}`,
        text: lang === "pt" ? "Combinado, só no resumo do dia." : "Okay, only in the day's summary.",
      },
    ],
  };
}

/** The agent at the other end of `channelId` when it is `userId`'s direct conversation with one. */
async function dmAgentOf(db: Database, orgId: string, userId: string, channelId: string): Promise<string | null> {
  const [c] = await db
    .select({ key: channels.dmKey })
    .from(channels)
    .where(
      and(eq(channels.orgId, orgId), eq(channels.id, channelId), eq(channels.kind, "dm"), isNull(channels.archivedAt)),
    );
  const parts = c?.key?.split("|") ?? [];
  if (parts.length !== 2 || !parts.includes(`u:${userId}`)) return null;
  const agent = parts.find((p) => p.startsWith("a:"));
  return agent ? agent.slice(2) : null;
}

/** Whether the agent is still there to ask (neither archived nor deleted). */
async function agentHere(db: Executor, orgId: string, agentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId), isNull(agents.archivedAt), isNull(agents.deletedAt)));
  return !!row;
}

/**
 * Who asks a pending question (§5): the agent its notices came from, while it is there and the question is younger
 * than `ASK_ROUTE_MS`; else the right hand, in the person's conversation with it.
 */
async function askerOf(db: Executor, orgId: string, ask: AskState, rightHand: string | null, now: Date) {
  const routed = now.getTime() - Date.parse(ask.at) >= ASK_ROUTE_MS;
  if (!routed && ask.agentId && (await agentHere(db, orgId, ask.agentId))) return ask.agentId;
  return rightHand;
}

/**
 * The person opened `channelId`: when it is their conversation with the agent a pending question is about (the right
 * hand's, once the question waited `ASK_ROUTE_MS` or that agent is gone), that agent asks it there, once. The question
 * is claimed under the person's lock before it is asked, so two devices opening the conversation at once ask it once.
 * A question pending past `ASK_PENDING_MS` is given up (`settleAsks`). Returns the message's id, or null when there was
 * nothing to ask here. Never throws.
 */
export async function askOnceOnOpen(
  deps: ArtifactDeps & { pubsub: PubSub },
  userId: string,
  orgId: string,
  channelId: string,
  now = new Date(),
): Promise<string | null> {
  let claimed: { category: GateCategory; agentId: string; before: AskState } | null = null;
  try {
    const agentId = await dmAgentOf(deps.db, orgId, userId, channelId);
    if (!agentId) return null;
    const rightHand = await rightHandId(deps.db, orgId);
    claimed = await deps.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`notice_gate:${orgId}:${userId}`}))`);
      const prefs = await readGatePrefs(tx, orgId, userId);
      const settled = settleAsks(prefs, now);
      let found: { category: GateCategory; agentId: string; before: AskState } | null = null;
      for (const category of LOWERABLE_CATEGORIES) {
        const ask = prefs.ask[category];
        if (ask?.state !== "pending") continue;
        if ((await askerOf(tx, orgId, ask, rightHand, now)) !== agentId) continue;
        found = { category, agentId, before: ask };
        prefs.ask[category] = { state: "asked", at: now.toISOString(), agentId };
        break;
      }
      if (found || settled) await writeGatePrefs(tx, orgId, userId, prefs);
      return found;
    });
    if (!claimed) return null;
    const { category } = claimed;
    const lang = langOf(await personLocale(deps.db, userId));
    const a = await createConversationArtifact(deps, { type: "agent", agentId, channelId, threadId: null }, orgId, {
      title: lang === "pt" ? "Continuar avisando?" : "Keep telling you?",
      content: { kind: "block", spec: parseBlockSpec(askSpec(lang)) },
    });
    await deps.db.insert(blockActions).values([
      { orgId, artifactId: a.id, act: "keep", kind: KEEP_KIND, payload: { category }, forUserId: userId },
      { orgId, artifactId: a.id, act: LESS_ACT, kind: LESS_KIND, payload: { category }, forUserId: userId },
    ]);
    const message = await insertMessage(deps.db, {
      orgId,
      channelId,
      threadId: null,
      author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
      body: askText(category, lang, claimed.before.agentId !== agentId),
      meta: { artifacts: [{ id: a.id, version: a.version, title: a.title }], [GATE_ASK_META]: { category } },
    });
    await publishMessageCreated(deps.pubsub, messageView(message));
    return message.id;
  } catch {
    // Claimed and never asked: it waits for the next opening again.
    if (claimed) {
      const { category, before } = claimed;
      const prefs = await readGatePrefs(deps.db, orgId, userId).catch(() => null);
      if (prefs?.ask[category]?.state === "asked") {
        prefs.ask[category] = before;
        await writeGatePrefs(deps.db, orgId, userId, prefs).catch(() => {});
      }
    }
    return null;
  }
}

/** The block actions of "Menos disso" for a card of `category`, to put beside its "Agora não". */
export const lessAction = (orgId: string, artifactId: string, category: GateCategory, forUserId: string | null) => ({
  orgId,
  artifactId,
  act: LESS_ACT,
  kind: LESS_KIND,
  payload: { category },
  forUserId,
});
