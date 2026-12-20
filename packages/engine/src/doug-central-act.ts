import type { PortalProvider, PubSub } from "@dougbot/adapters";
import { and, type Database, eq, schema } from "@dougbot/db";
import { approvalActionTitle } from "./approval-action-title";
import { portalColumnOf } from "./approval-portal";
import { portalClientNaming } from "./approval-portal-clients";
import { portalOf } from "./approval-portal-source";
import { decideApproval, listApprovals } from "./approvals";
import { decideProposal, listProposals } from "./context/proposals";
import { sha256 } from "./crypto";
import { openDm } from "./dms";
import { type DougCentralDecisionKind, portalTargetOf, proposalTitle } from "./doug-central";
import { ConflictError, ForbiddenError, NotFoundError, TooManyError, ValidationError } from "./errors";
import { postPersonMessage } from "./messages";
import { getMembership } from "./organizations";
import { ensureRightHand, rightHandId } from "./right-hand";
import { cardLang } from "./sector-cards/words";
import { workRefusal } from "./standing";

/**
 * What Doug Central does (docs/adr/doug-0212-doug-central.md §4–5): a message to each chosen workspace's Doug, a
 * decision decided where it lives, or handed to that workspace's Doug. Every step runs inside one workspace, with the
 * person's own permissions there; one workspace failing never stops the others, and each Doug only ever reads the
 * message sent to it.
 */

/** A Doug Central message is at most this long (a command, not a document). */
export const DOUG_CENTRAL_BODY_MAX = 8000;
/** At most this many workspaces in one send. */
export const DOUG_CENTRAL_TARGETS_MAX = 20;
/** A delegation's own instruction. */
export const DOUG_CENTRAL_INSTRUCTION_MAX = 2000;
/** At most this many decisions handed over in one go. */
export const DOUG_CENTRAL_DELEGATE_MAX = 50;

export type DougCentralSendResult =
  | { orgId: string; ok: true; channelId: string; messageId: string }
  | { orgId: string; ok: false; code: string; message: string };

export interface DougCentralActDeps {
  db: Database;
  pubsub: PubSub;
  /** The narrow checks `postPersonMessage` makes with a judge; none, none. */
  judge?: Parameters<typeof postPersonMessage>[0]["judge"];
  portal?: PortalProvider | null;
  now?: () => Date;
  /** A failure nobody wrote for the person (a bug, the database): reported here, and said as a plain failure. */
  onError?: (error: unknown, orgId: string) => void;
}

/** How a workspace's refusal reads in the results: its own code and words, or a plain failure for a bug. */
/**
 * The refusals a workspace may give (permissions, standing, a decision gone): their code and words go back. Anything
 * else is a fault whose words could carry internals: logged, and answered as `doug_central.failed`.
 */
const KNOWN_REFUSALS = [ForbiddenError, NotFoundError, ValidationError, ConflictError, TooManyError];

function failureOf(error: unknown, orgId: string, onError?: (error: unknown, orgId: string) => void) {
  if (!KNOWN_REFUSALS.some((kind) => error instanceof kind)) {
    onError?.(error, orgId);
    return {
      orgId,
      ok: false as const,
      code: "doug_central.failed",
      message: "This workspace couldn't take it right now",
    };
  }
  const e = error as Error & { code?: unknown };
  return {
    orgId,
    ok: false as const,
    code: typeof e.code === "string" ? e.code : "doug_central.failed",
    message: e.message,
  };
}

/** The same resend key per workspace, never one another workspace could claim (`clientId` is at most 64 chars). */
const clientIdFor = (clientId: string | null | undefined, orgId: string) =>
  clientId ? `dc-${sha256(`${clientId}|${orgId}`).slice(0, 40)}` : null;

/**
 * Posts `body` in the person's conversation with one workspace's Doug, as if typed there: refused where the workspace
 * can't work (`workRefusal`), where they may not post or talk to it (`openDm`, `postPersonMessage`).
 */
async function sendToDoug(
  deps: DougCentralActDeps,
  userId: string,
  orgId: string,
  input: { body: string; meta: Record<string, unknown>; clientId?: string | null },
): Promise<DougCentralSendResult> {
  try {
    const membership = await getMembership(deps.db, userId, orgId);
    if (!membership) throw new NotFoundError("You are not in this workspace", "doug_central.not_member");
    const refusal = workRefusal(membership.standing);
    if (refusal) throw refusal;
    // `ensureRightHand` answers only when it makes one: a workspace's Doug is read first, and made if it had none.
    const dougId = (await rightHandId(deps.db, orgId)) ?? (await ensureRightHand(deps.db, orgId));
    if (!dougId) throw new NotFoundError("This workspace has no Doug", "doug_central.no_doug");
    const channel = await openDm(deps.db, userId, orgId, { agentId: dougId }, { pubsub: deps.pubsub });
    const message = await postPersonMessage(
      { db: deps.db, pubsub: deps.pubsub, judge: deps.judge },
      userId,
      orgId,
      channel.id,
      { body: input.body, clientId: clientIdFor(input.clientId, orgId), meta: { dougCentral: input.meta } },
    );
    return { orgId, ok: true, channelId: channel.id, messageId: message.id };
  } catch (error) {
    return failureOf(error, orgId, deps.onError);
  }
}

const uniqueIds = (ids: readonly string[]) => [...new Set(ids)];

function checkBody(body: string, max: number, code: string) {
  const text = body.trim();
  if (!text) throw new ValidationError("Write something to send", `${code}_empty`);
  if (text.length > max) throw new ValidationError(`At most ${max} characters`, `${code}_too_long`, { max });
  return text;
}

/**
 * Global command (§5): the same message to each chosen workspace's Doug, one workspace at a time and each on its own.
 * The person chose the workspaces (`suggestDougCentralRoute` only suggests); every result says how its workspace went.
 */
export async function dispatchDougCentralMessage(
  deps: DougCentralActDeps,
  userId: string,
  input: { orgIds: string[]; body: string; clientId?: string | null },
): Promise<DougCentralSendResult[]> {
  const body = checkBody(input.body, DOUG_CENTRAL_BODY_MAX, "doug_central.body");
  const orgIds = uniqueIds(input.orgIds);
  if (orgIds.length === 0) throw new ValidationError("Choose at least one workspace", "doug_central.no_target");
  if (orgIds.length > DOUG_CENTRAL_TARGETS_MAX)
    throw new ValidationError(`At most ${DOUG_CENTRAL_TARGETS_MAX} workspaces at once`, "doug_central.too_many", {
      max: DOUG_CENTRAL_TARGETS_MAX,
    });
  // One after another: a slow workspace delays the next, never mixes with it, and the order of the answers is the asked.
  const results: DougCentralSendResult[] = [];
  for (const orgId of orgIds) {
    results.push(await sendToDoug(deps, userId, orgId, { body, meta: { via: "dispatch" }, clientId: input.clientId }));
  }
  return results;
}

export type DougCentralDecisionChoice = "approve" | "adjust" | "refuse";

export interface DougCentralDecideDeps extends Pick<DougCentralActDeps, "db" | "pubsub" | "now"> {
  /** How a refusal's lesson is judged (`decideApproval`'s `memory`). */
  memory?: Parameters<typeof decideApproval>[0]["memory"];
  /** What accepting a proposal may need (`decideProposal`'s options: files, and what deleting an agent stops). */
  proposal?: Omit<NonNullable<Parameters<typeof decideProposal>[5]>, "pubsub" | "finalText" | "via">;
}

/**
 * Decides one decision where it lives (§4): an approval through `decideApproval` and a proposal through
 * `decideProposal`, which check again who may decide it. Never "Aprovar sempre" (ADR 0173): a standing yes is only
 * given on the card itself. `adjust` refuses an approval with the person's words for the agent; a client's change on
 * the Portal is answered there or handed to the Doug (`delegate`).
 */
export async function decideDougCentralDecision(
  deps: DougCentralDecideDeps,
  userId: string,
  input: {
    orgId: string;
    kind: DougCentralDecisionKind;
    targetId: string;
    decision: DougCentralDecisionChoice;
    reason?: string;
  },
): Promise<{ orgId: string; kind: DougCentralDecisionKind; targetId: string; status: string }> {
  const membership = await getMembership(deps.db, userId, input.orgId);
  if (!membership) throw new NotFoundError("You are not in this workspace", "doug_central.not_member");
  const refusal = workRefusal(membership.standing);
  if (refusal) throw refusal;
  const reason = input.reason?.trim() || undefined;
  if (input.decision === "adjust" && !reason)
    throw new ValidationError("Say what to change", "doug_central.adjust_needs_reason");
  if (reason && reason.length > DOUG_CENTRAL_INSTRUCTION_MAX)
    throw new ValidationError(`At most ${DOUG_CENTRAL_INSTRUCTION_MAX} characters`, "doug_central.reason_too_long", {
      max: DOUG_CENTRAL_INSTRUCTION_MAX,
    });
  if (input.kind === "approval") {
    const view = await decideApproval(
      { db: deps.db, pubsub: deps.pubsub, now: deps.now, memory: deps.memory },
      userId,
      input.orgId,
      input.targetId,
      { decision: input.decision === "approve" ? "approve" : "refuse", reason },
    );
    return { orgId: input.orgId, kind: "approval", targetId: view.id, status: view.status };
  }
  if (input.kind === "proposal") {
    if (input.decision === "adjust")
      throw new ValidationError("Hand it to the Doug to change it", "doug_central.adjust_proposal");
    const decided = await decideProposal(
      deps.db,
      userId,
      input.orgId,
      input.targetId,
      input.decision === "approve" ? "accept" : "reject",
      { ...deps.proposal, pubsub: deps.pubsub },
    );
    return { orgId: input.orgId, kind: "proposal", targetId: decided.id, status: decided.status };
  }
  throw new ValidationError("A client's change is answered on the Portal", "doug_central.portal_not_decided");
}

const DELEGATE_WORDS = {
  pt: {
    one: (title: string) => `Cuide por mim desta decisão: «${title}».`,
    many: (titles: string[]) => `Cuide por mim destas decisões:\n${titles.map((t) => `- «${t}»`).join("\n")}`,
    instruction: (text: string) => `Minha orientação: ${text}`,
    approval: "aprovação",
    proposal: "proposta",
    portal: "ajuste pedido pelo cliente",
  },
  en: {
    one: (title: string) => `Please handle this decision for me: «${title}».`,
    many: (titles: string[]) => `Please handle these decisions for me:\n${titles.map((t) => `- «${t}»`).join("\n")}`,
    instruction: (text: string) => `My direction: ${text}`,
    approval: "approval",
    proposal: "proposal",
    portal: "change requested by the client",
  },
} as const;

/** The decision as the person may see it in that workspace, or why not (it doesn't wait on them, or isn't there). */
async function visibleDecision(
  deps: DougCentralActDeps,
  userId: string,
  orgId: string,
  item: { kind: DougCentralDecisionKind; targetId: string },
  lang: "pt" | "en",
): Promise<string> {
  const gone = () => new NotFoundError("That decision isn't waiting on you here", "doug_central.decision_not_found");
  if (item.kind === "approval") {
    const [view] = await listApprovals(deps.db, userId, orgId, { ids: [item.targetId] });
    if (view?.status !== "pending" || !view.canDecide) throw gone();
    return approvalActionTitle(view, lang) || view.title;
  }
  if (item.kind === "proposal") {
    const [p] = await listProposals(deps.db, userId, orgId, { ids: [item.targetId] });
    if (p?.status !== "pending" || !p.canDecide) throw gone();
    const agentId = p.agentId ?? p.proposedByAgentId;
    const [agent] = agentId
      ? await deps.db
          .select({ name: schema.agents.name })
          .from(schema.agents)
          .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, agentId)))
      : [];
    return proposalTitle(p, agent?.name ?? null, lang);
  }
  const target = portalTargetOf(item.targetId);
  const portal = target ? await portalOf(deps.db, deps.portal, orgId) : null;
  if (!target || !portal) throw gone();
  const [items, naming] = await Promise.all([portal.items(), portalClientNaming(deps.db, orgId)]);
  const post = items.find((i) => i.client === target.client && i.id === target.id);
  if (!post || portalColumnOf(post) !== "adjusting" || naming.hidden.has(post.client)) throw gone();
  return `${post.client} · ${post.title}`;
}

/**
 * Hands decisions to each workspace's Doug (§4, "Delegar" and "Delegar em lote"): one message per workspace, in the
 * person's conversation with its Doug, naming only that workspace's decisions. The Doug then acts on them with the
 * person's permissions (its cards and `decide_approvals`), never more. A decision that doesn't wait on the person in
 * its workspace fails its workspace's message and nothing is sent there.
 */
export async function delegateDougCentralDecisions(
  deps: DougCentralActDeps,
  userId: string,
  input: {
    items: { orgId: string; kind: DougCentralDecisionKind; targetId: string }[];
    instruction?: string;
    clientId?: string | null;
  },
): Promise<DougCentralSendResult[]> {
  if (input.items.length === 0) throw new ValidationError("Choose at least one decision", "doug_central.no_target");
  if (input.items.length > DOUG_CENTRAL_DELEGATE_MAX)
    throw new ValidationError(`At most ${DOUG_CENTRAL_DELEGATE_MAX} decisions at once`, "doug_central.too_many", {
      max: DOUG_CENTRAL_DELEGATE_MAX,
    });
  const instruction = input.instruction?.trim()
    ? checkBody(input.instruction, DOUG_CENTRAL_INSTRUCTION_MAX, "doug_central.instruction")
    : null;
  const [person] = await deps.db
    .select({ locale: schema.users.locale })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  const lang = cardLang(person?.locale);
  const w = DELEGATE_WORDS[lang];
  const byOrg = new Map<string, { kind: DougCentralDecisionKind; targetId: string }[]>();
  for (const item of input.items) {
    const list = byOrg.get(item.orgId) ?? [];
    if (!list.some((x) => x.kind === item.kind && x.targetId === item.targetId))
      list.push({ kind: item.kind, targetId: item.targetId });
    byOrg.set(item.orgId, list);
  }
  if (byOrg.size > DOUG_CENTRAL_TARGETS_MAX)
    throw new ValidationError(`At most ${DOUG_CENTRAL_TARGETS_MAX} workspaces at once`, "doug_central.too_many", {
      max: DOUG_CENTRAL_TARGETS_MAX,
    });
  const results: DougCentralSendResult[] = [];
  for (const [orgId, items] of byOrg) {
    let titles: string[];
    try {
      const membership = await getMembership(deps.db, userId, orgId);
      if (!membership) throw new NotFoundError("You are not in this workspace", "doug_central.not_member");
      titles = [];
      for (const item of items) {
        titles.push(`${await visibleDecision(deps, userId, orgId, item, lang)} (${w[item.kind]})`);
      }
    } catch (error) {
      results.push(failureOf(error, orgId, deps.onError));
      continue;
    }
    const head = titles.length === 1 ? w.one(titles[0] as string) : w.many(titles);
    const body = instruction ? `${head}\n\n${w.instruction(instruction)}` : head;
    results.push(
      await sendToDoug(deps, userId, orgId, {
        body,
        meta: {
          via: "delegate",
          instructed: instruction !== null,
          decisions: items.map((i) => ({ kind: i.kind, id: i.targetId })),
        },
        clientId: input.clientId,
      }),
    );
  }
  return results;
}

/** One decision handed to its workspace's Doug (`delegateDougCentralDecisions` with one item). */
export async function delegateDougCentralDecision(
  deps: DougCentralActDeps,
  userId: string,
  input: {
    orgId: string;
    kind: DougCentralDecisionKind;
    targetId: string;
    instruction?: string;
    clientId?: string | null;
  },
): Promise<DougCentralSendResult> {
  const [result] = await delegateDougCentralDecisions(deps, userId, {
    items: [{ orgId: input.orgId, kind: input.kind, targetId: input.targetId }],
    instruction: input.instruction,
    clientId: input.clientId,
  });
  return result as DougCentralSendResult;
}
