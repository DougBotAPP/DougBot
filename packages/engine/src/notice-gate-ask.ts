import type { PubSub } from "@dougbot/adapters";
import { and, type Database, eq, isNull, schema } from "@dougbot/db";
import { parseBlockSpec } from "@dougbot/ui/blocks/spec";
import { type ArtifactDeps, createConversationArtifact } from "./artifacts";
import { publishMessageCreated } from "./events";
import { insertMessage, messageView } from "./messages";
import { type GateCategory, LOWERABLE_CATEGORIES, readGatePrefs, writeGatePrefs } from "./notice-gate";
import { personLocale } from "./requester";
import { rightHandId } from "./right-hand";

const { channels, blockActions } = schema;

/**
 * The one question about a category (docs/adr/doug-0204-notice-gatekeeper.md §5): after three of its notices in a row
 * with no reaction, the next conversation the person opens with the agent that sent them (the right hand's, when the
 * agent is gone) asks, as a card that rings nothing: keep telling me, or only in the summary. Its buttons are
 * `notice_keep` and `notice_less` (`runBlockAct`); left unanswered for a day, the category goes to the summary.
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
  digest: { pt: "o resumo do dia", en: "the day's summary" },
  held_push: { pt: "avisos", en: "notices" },
};

/** "Menos disso" as a button: its words. */
export const lessLabel = (lang: Lang) => (lang === "pt" ? "Menos disso" : "Less of this");

/** The question, in the person's words. */
export function askText(category: GateCategory, lang: Lang): string {
  const what = WHAT[category][lang];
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

/**
 * The person opened `channelId`: when it is their conversation with the agent a pending question is about, that agent
 * asks it there, once. Returns the message's id, or null when there was nothing to ask here. Never throws.
 */
export async function askOnceOnOpen(
  deps: ArtifactDeps & { pubsub: PubSub },
  userId: string,
  orgId: string,
  channelId: string,
  now = new Date(),
): Promise<string | null> {
  try {
    const prefs = await readGatePrefs(deps.db, orgId, userId);
    const pending = LOWERABLE_CATEGORIES.filter((c) => prefs.ask[c]?.state === "pending");
    if (pending.length === 0) return null;
    const agentId = await dmAgentOf(deps.db, orgId, userId, channelId);
    if (!agentId) return null;
    const rightHand = await rightHandId(deps.db, orgId);
    const category = pending.find((c) => (prefs.ask[c]?.agentId ?? rightHand) === agentId);
    if (!category) return null;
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
      body: askText(category, lang),
      meta: { artifacts: [{ id: a.id, version: a.version, title: a.title }], [GATE_ASK_META]: { category } },
    });
    prefs.ask[category] = { state: "asked", at: now.toISOString(), agentId };
    await writeGatePrefs(deps.db, orgId, userId, prefs);
    await publishMessageCreated(deps.pubsub, messageView(message));
    return message.id;
  } catch {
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
