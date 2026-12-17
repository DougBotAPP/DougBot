import { MEETING_TERMINAL_STATES, type MeetingBridge, MeetingBridgeError } from "@dougbot/adapters";
import { and, eq, gt, gte, isNull, schema, sql } from "@dougbot/db";
import { formatTransparencyNotice, MEETING_DEFAULT_DISPLAY_NAME, parseMeetingUrl } from "@dougbot/engine";
import type { Context } from "hono";
import { requestLimitIp } from "../../http/client-ip";
import { relayError, requireOrg, type WalletRelayDeps, type WalletRelayEnv, walletRelayRouter } from "./kit";

const { meetingRelaySessions: sessions } = schema;

/**
 * DougBot's bot in other installations' Google Meet calls (docs/adr/doug-0126-meeting-bot.md, addendum 2026-12-15): no
 * credit asked, so bounded instead. The bot goes in with one Google account for everybody, and a burst of knocks on
 * strangers' doors is what would end it: hence the limits per installation, per address and for all of them together.
 */
export const WALLET_RELAY_MEETINGS_LIMITS = {
  perInstallation: { limit: 6, windowMs: 3600_000 },
  /** An installation is one free call away: what counts is also where it calls from. */
  perIp: { limit: 12, windowMs: 3600_000 },
  everyone: { limit: 60, windowMs: 3600_000 },
  /** How long one call may be, and all of an installation's in a day. */
  callSeconds: 3 * 3600,
  daySeconds: 6 * 3600,
} as const;

/** An installation that stopped pulling: the bot leaves by itself at ten minutes (`SERVER_ABSENT_LEAVE_MS`). */
const FORGOTTEN_MS = 11 * 60_000;
/** How long the workers' word on whether they have an account is believed. */
const SERVED_TTL_MS = 60_000;
const PULL_WAIT_MAX_SEC = 20;

export interface WalletRelayMeetingsDeps {
  bridge: MeetingBridge;
  /** Calls at once for all installations together (`WALLET_RELAY_MEETINGS`). */
  atOnce: number;
}

const served = new WeakMap<MeetingBridge, { at: number; value: Promise<boolean> }>();

/** Whether a worker here enters Google Meet with an account: without one this server's guests fare no better. */
export async function walletRelayMeetingsServed(deps: WalletRelayDeps): Promise<boolean> {
  const bridge = deps.services?.meetings?.bridge;
  if (!bridge) return false;
  const known = served.get(bridge);
  if (known && Date.now() - known.at < SERVED_TTL_MS) return known.value;
  const value = bridge
    .health()
    .then((workers) => {
      const signedIn = workers.some((w) => w.account);
      if (!signedIn && workers.length > 0)
        deps.log?.warn("meeting bot: no worker holds a Google sign-in; other installations aren't offered it", {
          workers: workers.length,
        });
      return signedIn;
    })
    .catch(() => false);
  served.set(bridge, { at: Date.now(), value });
  return value;
}

/**
 * `/api/wallet-relay/v1/meetings/sessions/{id}`, `id` being the installation's own: `PUT` sends the bot, `GET …/feed`
 * and `…/audio/{seq}` are what its worker says and hears, `POST …/ack`, `POST …/leave`, `DELETE`. What the bot says in
 * the call's chat is written here, never taken from the installation: it speaks with DougBot's account. The address,
 * the people and the audio cross this server and are never stored or logged.
 */
export function walletRelayMeetingsRoutes(deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  app.use("/meetings/*", requireOrg);
  const { db } = deps;
  type C = Context<WalletRelayEnv>;

  const mine = async (c: C) => {
    const [row] = await db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.installationId, c.get("installation").id),
          eq(sessions.wallet, c.get("wallet")),
          eq(sessions.key, c.req.param("id") ?? ""),
        ),
      );
    return row?.workerUrl ? { ...row, workerUrl: row.workerUrl } : null;
  };
  const notFound = (c: C) => relayError(c, 404, "meeting_not_found", "No such meeting");
  const off = (c: C) => relayError(c, 404, "meetings_unavailable", "This relay has no meeting bot");
  const over = (id: string) =>
    db
      .update(sessions)
      .set({ endedAt: new Date() })
      .where(and(eq(sessions.id, id), isNull(sessions.endedAt)));

  app.put("/meetings/sessions/:id", async (c) => {
    const meetings = deps.services?.meetings;
    if (!meetings || !(await walletRelayMeetingsServed(deps))) return off(c);
    const key = c.req.param("id");
    if (!/^[0-9a-f-]{36}$/i.test(key)) return relayError(c, 400, "invalid_session", "The session must be a uuid");
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const meeting = parseMeetingUrl(typeof body.meetingUrl === "string" ? body.meetingUrl : "");
    if (meeting?.platform !== "google_meet")
      return relayError(c, 400, "invalid_meeting", "Only Google Meet links go through here");
    const sessionCode = typeof body.sessionCode === "string" ? body.sessionCode : "";
    if (!/^[0-9a-f]{6}$/.test(sessionCode)) return relayError(c, 400, "invalid_code", "Invalid session code");

    const installation = c.get("installation").id;
    const wallet = c.get("wallet");
    const id = crypto.randomUUID();
    const now = new Date();
    const open = and(
      isNull(sessions.endedAt),
      gt(sessions.pulledAt, new Date(now.getTime() - FORGOTTEN_MS)),
      // Whatever an installation goes on asking, a call is over by then.
      gt(sessions.startedAt, new Date(now.getTime() - (WALLET_RELAY_MEETINGS_LIMITS.callSeconds + 1800) * 1000)),
    );
    const place = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('wallet-relay:meetings'))`);
      const busy = await tx
        .select({ installationId: sessions.installationId })
        .from(sessions)
        .where(open)
        .limit(meetings.atOnce + 1);
      if (busy.length >= meetings.atOnce || busy.some((s) => s.installationId === installation)) return "busy";
      const [day] = await tx
        .select({
          seconds: sql<number>`coalesce(sum(extract(epoch from coalesce(${sessions.endedAt}, ${sessions.pulledAt}) - ${sessions.startedAt})), 0)::int`,
        })
        .from(sessions)
        .where(
          and(
            eq(sessions.installationId, installation),
            gte(sessions.startedAt, new Date(now.getTime() - 24 * 3600_000)),
          ),
        );
      const left = WALLET_RELAY_MEETINGS_LIMITS.daySeconds - Number(day?.seconds ?? 0);
      if (left < 60) return "spent";
      const made = await tx
        .insert(sessions)
        .values({ id, installationId: installation, wallet, key, startedAt: now, pulledAt: now })
        .onConflictDoNothing()
        .returning({ id: sessions.id });
      return made.length > 0 ? { left } : "again";
    });
    if (place === "busy")
      return relayError(c, 409, "meetings_busy", "DougBot's meeting bots are all in other calls right now");
    if (place === "spent") return relayError(c, 429, "daily_limit", "This server used its hours of meetings for today");
    if (place === "again") return relayError(c, 409, "session_exists", "This session was already sent");

    // Counted only once a bot is to go: a refusal knocks on nobody's door.
    const ip = requestLimitIp(c.req.raw.headers, deps.trustedProxies);
    for (const [name, rule] of [
      [`i:${installation}`, WALLET_RELAY_MEETINGS_LIMITS.perInstallation],
      [`ip:${ip}`, WALLET_RELAY_MEETINGS_LIMITS.perIp],
      ["all", WALLET_RELAY_MEETINGS_LIMITS.everyone],
    ] as const) {
      const taken = await deps.rateLimiter.consume(`wallet-relay:meetings:${name}`, rule);
      if (!taken.allowed) {
        // It never went, so it isn't counted, and the installation may send it again.
        await db.delete(sessions).where(eq(sessions.id, id));
        c.header("retry-after", String(Math.max(1, Math.ceil((taken.resetAt.getTime() - Date.now()) / 1000))));
        return relayError(c, 429, "rate_limited", "Too many meetings in the last hour. Try again later");
      }
    }

    const maxDurationSec = Math.min(
      whole(body.maxDurationSec, 60, WALLET_RELAY_MEETINGS_LIMITS.callSeconds),
      place.left,
    );
    const proxyUser = `m.${id.slice(0, 12)}`;
    const proxyPass = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");
    try {
      const started = await meetings.bridge.startSession(
        { sessionId: id, mode: "direct", proxyUser, proxyPass, ttlSec: maxDurationSec + 900, upstream: null },
        {
          sessionId: id,
          platform: "google_meet",
          meetingUrl: meeting.canonicalUrl,
          displayName: MEETING_DEFAULT_DISPLAY_NAME,
          transparencyNotice: formatTransparencyNotice(MEETING_DEFAULT_DISPLAY_NAME, sessionCode),
          sessionCode,
          lobbyTimeoutSec: whole(body.lobbyTimeoutSec, 30, 900),
          maxDurationSec,
          emptyRoomTimeoutSec: whole(body.emptyRoomTimeoutSec, 30, 120),
          proxyUser,
          proxyPass,
          useLogoCamera: body.useLogoCamera !== false,
        },
        { orgId: "", relay: false, signedIn: true },
      );
      const [kept] = await db
        .update(sessions)
        .set({ workerUrl: started.workerUrl })
        .where(and(eq(sessions.id, id), isNull(sessions.endedAt)))
        .returning({ id: sessions.id });
      // Called back while it was being sent.
      if (!kept) {
        await meetings.bridge.cleanup(started.workerUrl, id).catch(() => {});
        return notFound(c);
      }
      return c.json({ bootId: started.bootId, state: started.state }, 201);
    } catch (error) {
      await over(id);
      if (error instanceof MeetingBridgeError && error.code === "busy")
        return relayError(c, 409, "meetings_busy", "DougBot's meeting bots are all in other calls right now");
      return failed(c);
    }
  });

  app.get("/meetings/sessions/:id/feed", async (c) => {
    const bridge = deps.services?.meetings?.bridge;
    const row = bridge && (await mine(c));
    if (!row) return notFound(c);
    const after = whole(c.req.query("after"), 0, Number.MAX_SAFE_INTEGER, 0);
    const wait = whole(c.req.query("wait"), 0, PULL_WAIT_MAX_SEC, PULL_WAIT_MAX_SEC);
    if (!row.endedAt && Date.now() - row.pulledAt.getTime() > 30_000)
      await db.update(sessions).set({ pulledAt: new Date() }).where(eq(sessions.id, row.id));
    try {
      const feed = await bridge.pullFeed(row.workerUrl, row.id, after, wait);
      if (MEETING_TERMINAL_STATES.has(feed.state) || feed.events.some((e) => e.kind === "ended" || e.kind === "failed"))
        await over(row.id);
      return c.json(feed, 200);
    } catch (error) {
      return lost(c, error, row.id);
    }
  });

  app.get("/meetings/sessions/:id/audio/:seq", async (c) => {
    const bridge = deps.services?.meetings?.bridge;
    const row = bridge && (await mine(c));
    const seq = Number(c.req.param("seq"));
    if (!row || !Number.isSafeInteger(seq) || seq < 1) return notFound(c);
    try {
      const audio = await bridge.fetchAudio(row.workerUrl, row.id, seq);
      return new Response(audio.bytes as Uint8Array<ArrayBuffer>, {
        headers: { "content-type": audio.contentType, "cache-control": "no-store" },
      });
    } catch (error) {
      // The piece is gone, not the call.
      return error instanceof MeetingBridgeError && error.code === "not_found" ? notFound(c) : failed(c);
    }
  });

  app.post("/meetings/sessions/:id/ack", async (c) => {
    const bridge = deps.services?.meetings?.bridge;
    const row = bridge && (await mine(c));
    if (!row) return notFound(c);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { seq?: unknown };
    try {
      await bridge.ack(row.workerUrl, row.id, whole(body.seq, 0, Number.MAX_SAFE_INTEGER, 0));
      return c.json({ ok: true }, 200);
    } catch {
      return failed(c);
    }
  });

  app.post("/meetings/sessions/:id/leave", async (c) => {
    const bridge = deps.services?.meetings?.bridge;
    const row = bridge && (await mine(c));
    if (!row) return notFound(c);
    try {
      await bridge.leave(row.workerUrl, row.id);
      return c.json({ ok: true }, 200);
    } catch {
      return failed(c);
    }
  });

  app.delete("/meetings/sessions/:id", async (c) => {
    const [row] = await db
      .update(sessions)
      .set({ endedAt: sql`coalesce(${sessions.endedAt}, now())` })
      .where(
        and(
          eq(sessions.installationId, c.get("installation").id),
          eq(sessions.wallet, c.get("wallet")),
          eq(sessions.key, c.req.param("id")),
        ),
      )
      .returning();
    if (row?.workerUrl) await deps.services?.meetings?.bridge.cleanup(row.workerUrl, row.id).catch(() => {});
    return c.json({ ok: true }, 200);
  });

  /** A worker that no longer knows the session ends it; one that didn't answer is asked again. */
  async function lost(c: C, error: unknown, id: string) {
    if (!(error instanceof MeetingBridgeError && error.code === "not_found")) return failed(c);
    await over(id);
    return notFound(c);
  }
  const failed = (c: C) =>
    relayError(c, 503, "meetings_unavailable", "The meeting bot didn't answer. Try again later", { retryable: true });

  return app;
}

/** A whole number inside its bounds; the most it may be, or `fallback`, when it isn't one. */
function whole(raw: unknown, min: number, max: number, fallback = max): number {
  const n = Math.floor(Number(raw));
  return raw === undefined || raw === null || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
}
