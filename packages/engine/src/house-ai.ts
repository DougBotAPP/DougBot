import type { ZimMedia } from "@dougbot/adapters";
import { and, type Executor, eq, isNull, schema, sql } from "@dougbot/db";
import type { Agent } from "./agents";
import { recordAudit } from "./audit";
import { ForbiddenError, ValidationError } from "./errors";
import { can, getMembership, requirePermission } from "./organizations";
import { monthStartUtc } from "./usage";

/**
 * The house AI (docs/adr/doug-0047-house-ai.md): the last stand-in of the Doug and the WhatsApp agent, after every AI
 * the workspace has (the agent's own, the person's stand-in accounts, the workspace's API key) failed. DeepSeek Flash on
 * this server's key (`HOUSE_AI_DEEPSEEK_KEY`), through the Model Gateway like any API call (budget first, usage
 * recorded), paid by the workspace in Zim Mídia credits by the token. Off until an owner or admin turns it on; it
 * stops at the workspace's monthly limit and when the wallet is empty.
 */
export interface HouseAi {
  apiKey: string;
  media: Pick<ZimMedia, "balance" | "chargeAi">;
  log?: { warn(message: string, data?: Record<string, unknown>): void };
}

/**
 * What an agent's `credentialId` says to think on the house AI's key: never a stored credential's id (those are uuids),
 * read only by the Model Gateway (`resolveKey`, `hasModelCredential`).
 */
export const HOUSE_AI_CREDENTIAL = "house";
export const HOUSE_AI_MODEL = "deepseek-flash";
/** What the line under the reply calls it when no language is known ("Answered with …", `postStandInLine`); the apps say it in the reader's words (`houseAi.via`). */
export const HOUSE_AI_LABEL = "DougBot's reserve AI";

/** The agent as the house AI thinks for it: the API brain, the house model, the house key. */
export const houseThinker = <T extends Agent>(agent: T): T => ({
  ...agent,
  brain: "model",
  model: HOUSE_AI_MODEL,
  credentialId: HOUSE_AI_CREDENTIAL,
  brainAccountId: null,
  brainAccountLentBy: null,
});

export const onHouseAi = (agent: Pick<Agent, "credentialId">) => agent.credentialId === HOUSE_AI_CREDENTIAL;

/**
 * Whether the house AI may answer here now: `unconfigured` (this server has none), `off` (the workspace didn't turn it
 * on), `limit` (the month's credits reached the workspace's limit), `empty` (the wallet has no credits), `ready`.
 */
export type HouseAiState = "unconfigured" | "off" | "limit" | "empty" | "ready";

/** The wallet's balance, read at most once a minute per workspace (a charge sets it right away). */
const BALANCE_TTL_MS = 60_000;
const balances = new Map<string, { balance: number; at: number }>();

async function walletBalance(house: HouseAi, orgId: string): Promise<number | null> {
  const seen = balances.get(orgId);
  if (seen && Date.now() - seen.at < BALANCE_TTL_MS) return seen.balance;
  const read = await house.media.balance(orgId).catch(() => null);
  if (!read) return null;
  balances.set(orgId, { balance: read.balance, at: Date.now() });
  return read.balance;
}

/** Forgets the wallets' balances (tests). */
export const forgetHouseBalances = () => balances.clear();

async function settingsOf(db: Executor, orgId: string) {
  const [row] = await db
    .select({ on: schema.organizationSettings.houseAi, monthly: schema.organizationSettings.houseAiMonthlyCredits })
    .from(schema.organizationSettings)
    .where(eq(schema.organizationSettings.orgId, orgId));
  return { on: row?.on ?? false, monthly: row?.monthly ?? null };
}

/** Credits the house AI took here this month. */
export async function houseSpentThisMonth(db: Executor, orgId: string, now = new Date()): Promise<number> {
  const { houseAiUses } = schema;
  const [row] = await db
    .select({ credits: sql<number>`coalesce(sum(${houseAiUses.credits}), 0)::int` })
    .from(houseAiUses)
    .where(
      and(
        eq(houseAiUses.orgId, orgId),
        sql`${houseAiUses.createdAt} >= ${monthStartUtc(now).toISOString()}::timestamptz`,
      ),
    );
  return Number(row?.credits ?? 0);
}

export async function houseAiState(db: Executor, house: HouseAi | null | undefined, orgId: string) {
  if (!house) return "unconfigured" as const;
  const settings = await settingsOf(db, orgId);
  if (!settings.on) return "off" as const;
  if (settings.monthly !== null && (await houseSpentThisMonth(db, orgId)) >= settings.monthly) return "limit" as const;
  // A wallet that doesn't answer now isn't known to be empty: the call goes, and its charge is retried.
  const balance = await walletBalance(house, orgId);
  if (balance !== null && balance <= 0) return "empty" as const;
  return "ready" as const;
}

/** What one house AI call is charged by: its usage row (the wallet's idempotency key) and its tokens. */
export interface HouseAiCall {
  orgId: string;
  agentId: string | null;
  usageRecordId: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

/** One try at the wallet; the row says what it took. Throws what the wallet said. */
async function chargeOnce(db: Executor, house: HouseAi, call: HouseAiCall): Promise<number> {
  const charged = await house.media.chargeAi(call.orgId, {
    idempotencyKey: call.usageRecordId,
    model: HOUSE_AI_MODEL,
    // A cache write is priced as input, as DeepSeek bills it.
    inputTokens: call.inputTokens + call.cacheWriteTokens,
    cachedInputTokens: call.cacheReadTokens,
    outputTokens: call.outputTokens,
  });
  balances.set(call.orgId, { balance: charged.balance, at: Date.now() });
  await db
    .update(schema.houseAiUses)
    .set({ credits: charged.credits, chargedAt: new Date() })
    .where(eq(schema.houseAiUses.id, call.usageRecordId));
  return charged.credits;
}

/**
 * Charges one house AI call to the wallet, by its usage row (the wallet's idempotency key): the row of the call first,
 * with its tokens, then the wallet, tried three times like the house voice's sessions (`settleHouse` in
 * `live-voice.ts`). A call the wallet still didn't take is charged later by `settleHouseAiCharges`. Never throws.
 */
export async function chargeHouseAi(db: Executor, house: HouseAi, call: HouseAiCall): Promise<number | null> {
  await db
    .insert(schema.houseAiUses)
    .values({
      id: call.usageRecordId,
      orgId: call.orgId,
      agentId: call.agentId,
      model: HOUSE_AI_MODEL,
      inputTokens: call.inputTokens + call.cacheWriteTokens,
      cachedInputTokens: call.cacheReadTokens,
      outputTokens: call.outputTokens,
    })
    .onConflictDoNothing();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((done) => setTimeout(done, attempt * 2000));
    try {
      return await chargeOnce(db, house, call);
    } catch (error) {
      house.log?.warn("house AI: the wallet didn't take a call", {
        usageRecordId: call.usageRecordId,
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return null;
}

/** How long a call waits before the sweep charges it (its own tries come first), and how far back it looks. */
const SETTLE_AFTER_MS = 5 * 60_000;
const SETTLE_WITHIN_MS = 30 * 24 * 3600_000;

/**
 * The house AI's calls the wallet didn't take when they were made (the Zim Mídia service was down): charged again by
 * their usage row, which the wallet charges once, so a call is never free and never paid twice. Returns how many it
 * charged now; one try each, the next sweep tries again.
 */
export async function settleHouseAiCharges(db: Executor, house: HouseAi, now = new Date(), limit = 200) {
  const { houseAiUses } = schema;
  const owed = await db
    .select()
    .from(houseAiUses)
    .where(
      and(
        isNull(houseAiUses.chargedAt),
        sql`${houseAiUses.createdAt} < ${new Date(now.getTime() - SETTLE_AFTER_MS).toISOString()}::timestamptz`,
        sql`${houseAiUses.createdAt} > ${new Date(now.getTime() - SETTLE_WITHIN_MS).toISOString()}::timestamptz`,
      ),
    )
    .orderBy(houseAiUses.createdAt)
    .limit(limit);
  let charged = 0;
  for (const row of owed) {
    try {
      await chargeOnce(db, house, {
        orgId: row.orgId,
        agentId: row.agentId,
        usageRecordId: row.id,
        inputTokens: row.inputTokens,
        cacheReadTokens: row.cachedInputTokens,
        cacheWriteTokens: 0,
        outputTokens: row.outputTokens,
      });
      charged++;
    } catch (error) {
      house.log?.warn("house AI: the wallet still didn't take a call", {
        usageRecordId: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
      // The wallet is down: the rest wait for the next sweep.
      if (!(error instanceof Error && "status" in error && (error as { status: number }).status === 402)) break;
    }
  }
  return charged;
}

export interface HouseAiView {
  /** This server has the house AI. */
  available: boolean;
  on: boolean;
  /** The most credits it may spend in a month here; null: no limit but the wallet. */
  monthlyCredits: number | null;
  spentThisMonth: number;
  /** The wallet's credits now; null when it didn't answer or the server has no house AI. */
  balance: number | null;
  state: HouseAiState;
  /** The person may turn it on and off and set its limit (`configure`). */
  editable: boolean;
}

export async function houseAiView(
  db: Executor,
  house: HouseAi | null | undefined,
  userId: string,
  orgId: string,
): Promise<HouseAiView> {
  const membership = await getMembership(db, userId, orgId);
  if (!membership) throw new ForbiddenError();
  const [settings, spentThisMonth, state] = await Promise.all([
    settingsOf(db, orgId),
    houseSpentThisMonth(db, orgId),
    houseAiState(db, house, orgId),
  ]);
  return {
    available: Boolean(house),
    on: settings.on,
    monthlyCredits: settings.monthly,
    spentThisMonth,
    balance: house ? await walletBalance(house, orgId) : null,
    state,
    editable: can(membership, "configure"),
  };
}

/** Turns the house AI on or off here and sets its monthly limit (`configure`). */
export async function setHouseAi(
  db: Executor,
  house: HouseAi | null | undefined,
  userId: string,
  orgId: string,
  change: { on?: boolean; monthlyCredits?: number | null },
): Promise<HouseAiView> {
  await requirePermission(db, userId, orgId, "configure");
  if (change.on && !house) throw new ValidationError("This server has no house AI", "house_ai.unavailable");
  const set = {
    ...(change.on !== undefined ? { houseAi: change.on } : {}),
    ...(change.monthlyCredits !== undefined ? { houseAiMonthlyCredits: change.monthlyCredits } : {}),
  };
  if (Object.keys(set).length) {
    await db
      .insert(schema.organizationSettings)
      .values({ orgId, ...set })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set });
    await recordAudit(db, {
      orgId,
      actor: { type: "person", id: userId },
      action: "house_ai.changed",
      target: { type: "house_ai", id: orgId },
      details: {
        ...(change.on !== undefined ? { on: change.on } : {}),
        ...(change.monthlyCredits !== undefined ? { monthlyCredits: change.monthlyCredits } : {}),
      },
    });
  }
  return houseAiView(db, house, userId, orgId);
}
