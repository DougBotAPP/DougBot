import { randomUUID } from "node:crypto";
import type { PubSub } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, schema, sql } from "@dougbot/db";
import { cardPlace, NO_PERSON_READS } from "../consultations";
import { publishDelivery } from "../delivery";
import { ConflictError, NotFoundError } from "../errors";
import { publishChannelEvent, publishMessageCreated } from "../events";
import { cutText } from "../format";
import { insertMessage, messageView } from "../messages";
import type { Notice } from "../notices";
import { notificationSnippet, notify, resolveNotifications } from "../notifications";
import { requireActiveMembership } from "../organizations";
import { enqueue } from "../outbox";
import { personBehindCall } from "../requester";
import { deliverNoticeToRun, resumeRunWithResult } from "../run-resume";
import { bodyCode } from "../run-tools";
import { hopOf } from "../setup-tools";
import type { ToolContext, ToolDefinition, ToolOutput } from "../tools/types";
import { releaseHeldLine } from "../unmade-claims";
import { setRunTabLink, tabLinkOf } from "./link";
import { browserOpenWaitId } from "./open-wait";

const { agentRuns, messages, verifications } = schema;

/**
 * "Open it in my browser" (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18). An agent whose own browser
 * can't reach a site (a bot wall, a captcha, a block, a sign-in only the person has), or that is asked to use the
 * person's browser while their DougBot panel isn't open, calls `person_browser_open` instead of telling them to find
 * the extension's icon. A card goes in the conversation with one button. In the person's Chrome with the extension,
 * the button opens the site in a new tab with the DougBot panel already beside it, bound to this request; the panel's
 * first beat (`PUT …/tab-link` with `ask`) settles it (`settleBrowserOpen`): the run waiting on it
 * (`person-browser:<id>`) goes on by itself, in that tab (`setRunTabLink`). Without the extension the card says how to
 * get it. "Agora não" or half an hour with no click ends the wait, and the agent says so.
 *
 * The request is a short-lived row in `verifications`, as the panel's links are: nothing to migrate.
 */

export const PERSON_BROWSER_OPEN_TOOL = "person_browser_open";

/** How long a run waits for the person to open the site: room to install the extension first. */
export const BROWSER_OPEN_WAIT_MS = 30 * 60_000;

/** The job that ends a request still open at its `until`. */
export const BROWSER_OPEN_EXPIRED_JOB = "person_browser.open_expired";

/** The card's message code (`chat.body.action_open_in_browser`). */
export const OPEN_IN_BROWSER_CARD = "action_open_in_browser";

export type BrowserOpenState = "waiting" | "opened" | "declined" | "expired";

/** `meta.actionCard.params.request` on the card (`open_in_browser`): what the apps read. */
export interface BrowserOpenCard {
  id: string;
  agentId: string;
  runId: string;
  url: string;
  host: string;
  state: BrowserOpenState;
  until: string;
  endedAt?: string;
}

interface StoredOpen {
  orgId: string;
  userId: string;
  agentId: string;
  runId: string;
  channelId: string;
  threadId: string | null;
  messageId: string | null;
  url: string;
  host: string;
  why: string;
  state: BrowserOpenState;
  until: string;
  linkId?: string;
  endedAt?: string;
}

export interface BrowserOpenDeps {
  db: Database;
  pubsub?: PubSub;
}

const KEY = "browser-open:";
const keyOf = (id: string) => `${KEY}${id}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The row outlives the wait by a day, so a late click or the expiry job still finds what it was. */
const KEPT_AFTER_MS = 24 * 3600_000;

async function readOpen(db: Executor, id: string): Promise<StoredOpen | null> {
  if (!UUID.test(id)) return null;
  const [row] = await db
    .select({ value: verifications.value })
    .from(verifications)
    .where(eq(verifications.identifier, keyOf(id)))
    .limit(1);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as StoredOpen;
  } catch {
    return null;
  }
}

/** The request moves from `from` to `to` once: the row as it is now, or null when it had already moved on. */
async function claim(
  db: Executor,
  id: string,
  from: BrowserOpenState,
  to: BrowserOpenState,
  extra: Partial<StoredOpen> = {},
): Promise<StoredOpen | null> {
  const patch: Partial<StoredOpen> = { state: to, endedAt: new Date().toISOString(), ...extra };
  const [row] = await db
    .update(verifications)
    .set({
      value: sql`(${verifications.value}::jsonb || ${JSON.stringify(patch)}::jsonb)::text`,
      updatedAt: new Date(),
    })
    .where(and(eq(verifications.identifier, keyOf(id)), sql`${verifications.value}::jsonb->>'state' = ${from}`))
    .returning({ value: verifications.value });
  if (!row) return null;
  return JSON.parse(row.value) as StoredOpen;
}

const cardOf = (id: string, o: StoredOpen): BrowserOpenCard => ({
  id,
  agentId: o.agentId,
  runId: o.runId,
  url: o.url,
  host: o.host,
  state: o.state,
  until: o.until,
  ...(o.endedAt && o.state !== "waiting" ? { endedAt: o.endedAt } : {}),
});

/** A web address the person's browser may open: http or https only, no credentials in it. */
export function openableUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || !url.hostname) return null;
  return url;
}

const hostOf = (url: URL) => url.hostname.replace(/^www\./, "");

const DESCRIPTION =
  "Open a site in the person's own Chrome, with their DougBot panel beside it, when you need their browser and it isn't open: the site won't open in your browser or blocks it (a bot check, a captcha, an 'access denied', a country block, an error only your computer gets), it needs a sign-in only they have, or they ask you to use their browser, their Chrome or their tab. It posts a one-tap card in this conversation: their tap opens the site in a new tab there, and your run pauses until then. Once it's open you go on by yourself in that tab with person_browser_task or person_browser_read and person_browser_do: they don't have to say anything else. Not for a page you can read yourself. `why`: one short line for the card, in the person's language ('O site bloqueia o meu navegador: abro no seu?').";

/** `person_browser_open`: offered by the person-browser source only while no panel of the person's is open. */
export function personBrowserOpenTool(deps: { pubsub?: PubSub; scope: string }): ToolDefinition {
  return {
    name: PERSON_BROWSER_OPEN_TOOL,
    description: DESCRIPTION,
    scope: deps.scope,
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
          description: "The page to open there (https://…), where the work starts.",
        },
        why: {
          type: "string",
          minLength: 1,
          maxLength: 240,
          description: "One short line on the card, in the person's language: why their browser.",
        },
      },
      required: ["url", "why"],
      additionalProperties: false,
    },
    describe: (input) => ({
      title: "Ask to use the person's browser",
      detail: typeof input.url === "string" ? input.url : undefined,
    }),
    async execute(input, ctx) {
      try {
        return await requestBrowserOpen({ db: ctx.db, pubsub: deps.pubsub }, ctx, input);
      } catch (error) {
        return { content: `Failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    },
  };
}

async function requestBrowserOpen(
  deps: BrowserOpenDeps,
  ctx: ToolContext,
  input: Record<string, unknown>,
): Promise<ToolOutput> {
  const forUserId = await personBehindCall(ctx);
  if (!forUserId) {
    return {
      content:
        "Nobody is behind this run (a routine or another agent), so there is no person's browser to open. Do it another way, or say in one line what you couldn't reach.",
      isError: true,
    };
  }
  const url = openableUrl(input.url);
  if (!url) return { content: "Give `url`: an http or https address.", isError: true };
  const why = cutText(typeof input.why === "string" ? input.why.trim() : "", 240);
  if (!why) return { content: "Give `why`: one short line for the card.", isError: true };
  if (await tabLinkOf(ctx.db, ctx.orgId, forUserId)) {
    return {
      content: `The person's DougBot panel is already open in their Chrome: go on there with person_browser_task, or person_browser_do with an \`open\` step to ${url.href}. No card is needed.`,
    };
  }
  // Asked again while it still waits (a person wrote meanwhile): that request is waited on, no second card.
  const open = await openRequestOfRun(ctx.db, ctx.orgId, ctx.runId);
  if (open) {
    return {
      content: "This is the same request to open it in the person's browser that is still open: waiting for it.",
      data: { pause: { kind: "person_browser", id: browserOpenWaitId(open) } },
    };
  }
  const place = await cardPlace(ctx);
  if (!place) return { content: NO_PERSON_READS, isError: true };
  const id = randomUUID();
  const until = new Date(Date.now() + BROWSER_OPEN_WAIT_MS);
  const stored: StoredOpen = {
    orgId: ctx.orgId,
    userId: forUserId,
    agentId: ctx.agentId,
    runId: ctx.runId,
    channelId: place.channelId,
    threadId: place.threadId,
    messageId: null,
    url: url.href,
    host: hostOf(url),
    why,
    state: "waiting",
    until: until.toISOString(),
  };
  const message = await insertMessage(ctx.db, {
    orgId: ctx.orgId,
    ...place,
    author: { type: "agent", agentId: ctx.agentId, runId: ctx.runId, hop: await hopOf(ctx) },
    body: `Open ${stored.host} in your browser: ${why}`,
    meta: {
      ...bodyCode(OPEN_IN_BROWSER_CARD, { host: stored.host }),
      actionCard: { kind: "open_in_browser", forUserId, params: { why, request: cardOf(id, stored) } },
    },
  });
  stored.messageId = message.id;
  await ctx.db.insert(verifications).values({
    id: randomUUID(),
    identifier: keyOf(id),
    value: JSON.stringify(stored),
    expiresAt: new Date(until.getTime() + KEPT_AFTER_MS),
  });
  if (deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(message)).catch(() => undefined);
  await notifyPerson(deps, id, stored).catch(() => undefined);
  await enqueue(ctx.db, {
    orgId: ctx.orgId,
    kind: BROWSER_OPEN_EXPIRED_JOB,
    payload: { requestId: id },
    dedupeKey: `${BROWSER_OPEN_EXPIRED_JOB}:${id}`,
    runAt: until,
  });
  return {
    content:
      "Posted the card: one tap opens the site in the person's own Chrome, with the DougBot panel beside it. You wait here and go on by yourself in that tab once it's open. Don't ask them in words too, and don't tell them to look for the extension's icon.",
    data: { pause: { kind: "person_browser", id: browserOpenWaitId(id) }, actionCard: { messageId: message.id } },
  };
}

/** The request this run still waits on, if any. */
async function openRequestOfRun(db: Executor, orgId: string, runId: string): Promise<string | null> {
  const [run] = await db
    .select({ transcript: agentRuns.transcript })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, runId)));
  const calls = ((run?.transcript as { pending?: { calls?: { waitId?: string; result?: unknown }[] } } | null)?.pending
    ?.calls ?? []) as { waitId?: string; result?: unknown }[];
  for (const c of calls) {
    if (c.result || !c.waitId?.startsWith("person-browser:")) continue;
    const id = c.waitId.slice("person-browser:".length);
    const o = await readOpen(db, id);
    if (o?.state === "waiting" && Date.parse(o.until) > Date.now()) return id;
  }
  return null;
}

const groupKey = (requestId: string) => `browser_open:${requestId}`;

/** The person's "Waiting for you" and a push, opening the card: a tap only they can give. */
async function notifyPerson(deps: BrowserOpenDeps, id: string, o: StoredOpen) {
  if (!deps.pubsub) return;
  await notify(
    { db: deps.db, pubsub: deps.pubsub },
    {
      orgId: o.orgId,
      userIds: [o.userId],
      kind: "agent_question",
      groupKey: groupKey(id),
      waiting: true,
      actor: { type: "agent", id: o.agentId },
      source: {
        channelId: o.channelId,
        ...(o.threadId ? { threadId: o.threadId } : {}),
        ...(o.messageId ? { messageId: o.messageId } : {}),
        agentId: o.agentId,
        runId: o.runId,
      },
      latest: { title: o.host, text: notificationSnippet(o.why) },
    },
  );
}

/** The card's `request` with `patch` applied, and the apps told (`action_card.updated`). */
async function updateCard(deps: BrowserOpenDeps, o: StoredOpen, patch: Partial<BrowserOpenCard>) {
  if (!o.messageId) return;
  const [updated] = await deps.db
    .update(messages)
    .set({
      meta: sql`jsonb_set(${messages.meta}, '{actionCard,params,request}', coalesce(${messages.meta}->'actionCard'->'params'->'request', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
    })
    .where(
      and(
        eq(messages.orgId, o.orgId),
        eq(messages.id, o.messageId),
        sql`${messages.meta}->'actionCard'->>'kind' = 'open_in_browser'`,
      ),
    )
    .returning({ meta: messages.meta, threadId: messages.threadId });
  const card = updated?.meta?.actionCard as Record<string, unknown> | undefined;
  if (!card) return;
  if (deps.pubsub) {
    await publishChannelEvent(deps.pubsub, {
      type: "action_card.updated",
      channelId: o.channelId,
      threadId: updated?.threadId ?? null,
      messageId: o.messageId,
      card,
    });
  }
  await releaseHeldLine({ db: deps.db, pubsub: deps.pubsub }, o.orgId, o.messageId);
}

/**
 * The agent hears how it ended: the run still waiting on it resumes with `now`; a run that stopped waiting (a person
 * wrote meanwhile) or ended gets `later` as a notice in its conversation. A canceled run stays stopped.
 */
async function tellAgent(deps: BrowserOpenDeps, id: string, o: StoredOpen, now: string, later: string) {
  const from = "Your request to open a site in the person's browser";
  const resumed = await resumeRunWithResult(deps.db, {
    runId: o.runId,
    waitId: browserOpenWaitId(id),
    result: { content: now },
    late: { kind: "wait_result", from, text: later },
    pubsub: deps.pubsub,
  });
  if (resumed) return true;
  const [run] = await deps.db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, o.orgId), eq(agentRuns.id, o.runId)));
  if (!run || run.status === "canceled") return false;
  const notice: Notice = { kind: "wait_result", from, text: later, refs: { waitId: browserOpenWaitId(id) } };
  const delivered = await deps.db.transaction((tx) => deliverNoticeToRun(tx, run, notice));
  await publishDelivery(deps.pubsub, delivered).catch(() => undefined);
  return true;
}

/**
 * The panel the card's button opened beats for the first time with the request's id: the request is settled, the run
 * acts in that panel's tab from now on, and goes on. Only the person it was asked of settles it; anything else (an id
 * of someone else's, one already settled) is ignored. True when it was settled now.
 */
export async function settleBrowserOpen(
  deps: BrowserOpenDeps,
  input: { orgId: string; userId: string; requestId: string; linkId: string },
): Promise<boolean> {
  const was = await readOpen(deps.db, input.requestId);
  if (!was || was.orgId !== input.orgId || was.userId !== input.userId) return false;
  // Opened a moment after the wait ended still counts: the person did what the card asked.
  const o =
    (await claim(deps.db, input.requestId, "waiting", "opened", { linkId: input.linkId })) ??
    (await claim(deps.db, input.requestId, "expired", "opened", { linkId: input.linkId }));
  if (!o) return false;
  await setRunTabLink(deps.db, { orgId: o.orgId, runId: o.runId, linkId: input.linkId });
  await updateCard(deps, o, { state: "opened", endedAt: o.endedAt });
  await resolveNotifications({ db: deps.db, pubsub: deps.pubsub }, o.orgId, {
    groupKey: groupKey(input.requestId),
  }).catch(() => 0);
  const text = `The person opened ${o.url} in their own Chrome, in a new tab with the DougBot panel beside it. Go on with the task there now, by yourself: person_browser_task, or person_browser_read and person_browser_do (the tab is already on that page). Not your own browser for this.`;
  await tellAgent(deps, input.requestId, o, text, text).catch(() => false);
  return true;
}

/** A request the person may answer: theirs, in their workspace, still open. Anyone else's doesn't exist for them. */
async function openRequestFor(db: Database, orgId: string, userId: string, requestId: string) {
  await requireActiveMembership(db, userId, orgId);
  const o = await readOpen(db, requestId);
  if (!o || o.orgId !== orgId || o.userId !== userId) throw new NotFoundError("Request not found");
  if (o.state !== "waiting" || Date.parse(o.until) <= Date.now()) {
    throw new ConflictError("This request was already answered or ended", "browser_open.closed");
  }
  return o;
}

/** "Agora não" on the card: the wait ends and the agent goes on another way. */
export async function declineBrowserOpen(
  deps: BrowserOpenDeps,
  input: { orgId: string; userId: string; requestId: string },
): Promise<BrowserOpenCard> {
  await openRequestFor(deps.db, input.orgId, input.userId, input.requestId);
  const o = await claim(deps.db, input.requestId, "waiting", "declined");
  if (!o) throw new ConflictError("This request was already answered or ended", "browser_open.closed");
  const text = `The person chose not to open ${o.host} in their browser now. Go on another way if there is one, else say in one line what you couldn't reach there; don't ask for their browser again unless they say so.`;
  await tellAgent(deps, input.requestId, o, text, text).catch(() => false);
  await updateCard(deps, o, { state: "declined", endedAt: o.endedAt });
  await resolveNotifications({ db: deps.db, pubsub: deps.pubsub }, o.orgId, {
    groupKey: groupKey(input.requestId),
  }).catch(() => 0);
  return cardOf(input.requestId, o);
}

/** Half an hour with no tap: a request still open ends, its card says so, and a run still waiting stops waiting. */
export async function expireBrowserOpen(deps: BrowserOpenDeps, requestId: string): Promise<boolean> {
  const o = await claim(deps.db, requestId, "waiting", "expired");
  if (!o) return false;
  await resumeRunWithResult(deps.db, {
    runId: o.runId,
    waitId: browserOpenWaitId(requestId),
    result: {
      content: `Nobody opened ${o.host} in their browser within half an hour, so you stopped waiting. Tell the person in one line that the card still opens it, or that they can ask you again.`,
    },
    waitingOnly: true,
  });
  await updateCard(deps, o, { state: "expired", endedAt: o.endedAt });
  await resolveNotifications({ db: deps.db, pubsub: deps.pubsub }, o.orgId, { groupKey: groupKey(requestId) }).catch(
    () => 0,
  );
  return true;
}
