import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  chatActivityTopic,
  createMemoryPresence,
  createMemoryPubSub,
  createMemoryRateLimiter,
  orgTopic,
  type PubSub,
} from "@dougbot/adapters";
import { loadConfig } from "@dougbot/config";
import { createTestDatabase } from "@dougbot/db/testing";
import { openDm } from "@dougbot/engine";
import { parseCookies } from "better-auth/cookies";
import { z } from "zod";
import { createAuth, mayHaveSession, sessionCacheKey } from "../src/auth";
import { type BrowserSocketData, createRealtime, type SocketData } from "../src/realtime/ws";
import { isUuid } from "../src/routes/app/context";

describe("isUuid parity with Zod v4 z.uuid()", () => {
  test("matches z.uuid().safeParse across RFC 4122/9562 versions, nil/max, case, and invalid inputs", () => {
    const schema = z.uuid();
    const cases: unknown[] = [
      // Versions 1..8
      "550e8400-e29b-11d4-a716-446655440000",
      "550e8400-e29b-21d4-8716-446655440000",
      "550e8400-e29b-31d4-9716-446655440000",
      "550e8400-e29b-41d4-b716-446655440000",
      "550e8400-e29b-51d4-A716-446655440000",
      "0193a2b4-0000-6000-8000-000000000000",
      "0193a2b4-0000-7000-9000-000000000000",
      "0193a2b4-0000-8000-B000-000000000000",
      // Uppercase valid
      "550E8400-E29B-41D4-A716-446655440000",
      // Nil & max UUIDs
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
      // Invalid version / variant
      "550e8400-e29b-01d4-a716-446655440000",
      "550e8400-e29b-91d4-a716-446655440000",
      "550e8400-e29b-41d4-0716-446655440000",
      "550e8400-e29b-41d4-c716-446655440000",
      "550e8400-e29b-41d4-f716-446655440000",
      // Malformed strings and non-strings
      "",
      "not-a-uuid",
      "550e8400e29b41d4a716446655440000",
      "550e8400-e29b-41d4-a716-446655440000 ",
      " 550e8400-e29b-41d4-a716-446655440000",
      "550e8400-e29b-41d4-a716-44665544000g",
      null,
      undefined,
      123,
      {},
    ];
    for (const value of cases) {
      expect(isUuid(value), String(value)).toBe(schema.safeParse(value).success);
    }
  });
});

describe("sessionCacheKey and mayHaveSession cookie scan parity", () => {
  const referenceKey = (headers: Headers): string | null => {
    const authz = headers.get("authorization");
    if (authz) return `b:${new Bun.CryptoHasher("sha256").update(authz).digest("hex")}`;
    const cookie = headers.get("cookie");
    if (!cookie) return null;
    const tokens: string[] = [];
    for (const [name, value] of parseCookies(cookie))
      if (/(?:^|\.)session_token$/.test(name)) tokens.push(`${name}=${value}`);
    return tokens.length > 0 ? tokens.sort().join("; ") : null;
  };
  const referenceMay = (headers: Headers) => headers.has("authorization") || referenceKey(headers) !== null;

  test("produces byte-identical output to Better Auth parseCookies across cookie edge cases", () => {
    const samples: Record<string, string>[] = [
      {},
      { cookie: "" },
      { cookie: "a=1" },
      { cookie: "theme=dark; locale=pt-BR; other_session_token=nope" },
      { cookie: "session_token=abc123" },
      { cookie: "session_token=" },
      { cookie: "better-auth.session_token=tok_1.sig_2" },
      { cookie: "__Secure-better-auth.session_token=tok%2Fabc%3D123" },
      { cookie: ' \t better-auth.session_token \t = \t "tok%20quoted" \t ; foo=bar' },
      { cookie: "better-auth.session_token=first; foo=1; better-auth.session_token=second" },
      { cookie: "b.session_token=2; a.session_token=1; b.session_token=3" },
      { cookie: "better-auth.session_token=malformed%ZZpercent" },
      { cookie: "better-auth.session_token=valid; bad name.session_token=1" },
      { cookie: 'better-auth.session_token=""bad""' },
      { cookie: "better-auth.session_token=ok; better-auth.session_token=bad\x01ctrl" },
      { cookie: "noequals; better-auth.session_token=after_malformed; trailing" },
      {
        cookie: [
          ...Array.from({ length: 24 }, (_, i) => `k_${i}=v%20${i}%2F%3D`),
          "__Secure-better-auth.session_token=multi%2Bval",
          "better-auth.session_token=plain",
        ].join("; "),
      },
      { authorization: "Bearer secret-token-123" },
      { authorization: "" },
      { authorization: "Bearer x", cookie: "better-auth.session_token=ignored" },
    ];
    for (const init of samples) {
      const headers = new Headers(init);
      expect(sessionCacheKey(headers), JSON.stringify(init)).toBe(referenceKey(headers));
      expect(mayHaveSession(headers), JSON.stringify(init)).toBe(referenceMay(headers));
    }
  });
});

describe("WebSocket hub orgTopic reference counting and browsersByOrgUser dispatch", () => {
  test("subscribes once per org, unsubscribes on last close, and routes revocation and activity by user", async () => {
    const { db, close } = await createTestDatabase();
    try {
      const config = loadConfig({
        DATABASE_URL: "postgres://localhost:5432/test",
        DOUGBOT_SECRET: "x".repeat(32),
        PUBLIC_URL: "http://localhost:3000",
      });
      const basePubSub = createMemoryPubSub();
      const orgSubs = new Map<string, number>();
      const pubsub: PubSub = {
        publish: (topic, event) => basePubSub.publish(topic, event),
        subscribe(topic, handler) {
          if (topic.startsWith("org:")) orgSubs.set(topic, (orgSubs.get(topic) ?? 0) + 1);
          const off = basePubSub.subscribe(topic, handler);
          return () => {
            if (topic.startsWith("org:")) orgSubs.set(topic, (orgSubs.get(topic) ?? 1) - 1);
            off();
          };
        },
      };
      const presence = createMemoryPresence();
      const rateLimiter = createMemoryRateLimiter();
      const log = { debug() {}, info() {}, warn() {}, error() {}, flush: async () => true };
      const auth = createAuth({ db, config, log, emailDelivers: false, rateLimiter, pubsub });
      const { addMember, setup } = await import("../../../packages/engine/test/fixtures");
      const f = await setup();
      try {
        const bob = await addMember(f.db, f.org.id, "member", "bob");
        const carol = await addMember(f.db, f.org.id, "member", "carol");
        const dm = await openDm(f.db, f.owner.id, f.org.id, { userId: bob.id });

        const rt = createRealtime({ db: f.db, auth, config, pubsub, presence, rateLimiter, log });
        const makeSocket = (userId: string, conn: string) => {
          const sent: Record<string, unknown>[] = [];
          const closed: { code?: number; reason?: string }[] = [];
          const ws = {
            readyState: 1,
            sent,
            closed,
            data: {
              kind: "browser" as const,
              connectionId: conn,
              user: { id: userId, name: userId, email: `${userId}@example.com`, image: null },
              sessionToken: `tok-${conn}`,
              sessionValidatedAt: Date.now() + 60_000,
              sessionCheckInFlight: null,
              sessionTimer: null,
              orgId: f.org.id,
              subscriptions: new Map(),
              system: [],
              pending: new Map(),
              browsers: new Map(),
              browserPacers: new Map(),
              frameSockets: new Map(),
              browserOrder: 0,
              browserFps: new Map(),
            } satisfies BrowserSocketData,
            send(text: string) {
              sent.push(JSON.parse(text) as Record<string, unknown>);
              return 1;
            },
            close(code?: number, reason?: string) {
              closed.push({ code, reason });
              this.readyState = 3;
            },
          };
          return ws;
        };

        const ownerWs = makeSocket(f.owner.id, "c-owner");
        const bobWs1 = makeSocket(bob.id, "c-bob-1");
        const bobWs2 = makeSocket(bob.id, "c-bob-2");
        const carolWs = makeSocket(carol.id, "c-carol");
        for (const ws of [ownerWs, bobWs1, bobWs2, carolWs]) {
          await rt.websocket.open(ws as unknown as Bun.ServerWebSocket<SocketData>);
        }

        // Hub maintains exactly one orgTopic subscription for all 4 sockets in the org.
        expect(orgSubs.get(orgTopic(f.org.id))).toBe(1);

        // `channel.activity` uses `browsersByOrgUser` (2 DM members < 4 org sockets): both of Bob's tabs hear it,
        // neither the author (owner) nor Carol does.
        await pubsub.publish(chatActivityTopic, {
          type: "channel.activity",
          orgId: f.org.id,
          channelId: dm.id,
          threadId: null,
          authorUserId: f.owner.id,
          mentionedUserIds: [],
        });
        await Bun.sleep(20);
        const activityOf = (ws: ReturnType<typeof makeSocket>) =>
          ws.sent.filter((m) => (m.event as { type?: string } | undefined)?.type === "channel.activity");
        expect(activityOf(bobWs1)).toHaveLength(1);
        expect(activityOf(bobWs2)).toHaveLength(1);
        expect(activityOf(ownerWs)).toHaveLength(0);
        expect(activityOf(carolWs)).toHaveLength(0);

        // `membership.revoked` closes both of Bob's sockets in O(1) without touching Owner or Carol.
        await pubsub.publish(orgTopic(f.org.id), { type: "membership.revoked", userId: bob.id });
        expect(bobWs1.closed).toEqual([{ code: 4403, reason: "membership revoked" }]);
        expect(bobWs2.closed).toEqual([{ code: 4403, reason: "membership revoked" }]);
        expect(ownerWs.closed).toHaveLength(0);
        expect(carolWs.closed).toHaveLength(0);

        // Closing all sockets cleanly unsubscribes the hub-level orgTopic listener (zero leak).
        for (const ws of [ownerWs, bobWs1, bobWs2, carolWs]) {
          await rt.websocket.close(ws as unknown as Bun.ServerWebSocket<SocketData>, 1000, "done");
        }
        expect(orgSubs.get(orgTopic(f.org.id))).toBe(0);
      } finally {
        await f.close();
      }
    } finally {
      await close();
    }
  });
});

describe("lazy cold-boot imports", () => {
  test("importing start.ts does not eagerly load imapflow, MCP SDK/server/ajv, xmldom, or HTTP/operator routers", async () => {
    const startPath = resolve(import.meta.dir, "../src/start.ts");
    const proc = Bun.spawn(
      [
        "bun",
        "-e",
        `await import(${JSON.stringify(startPath)});
        const loaded = Object.keys(require.cache);
        const forbidden = [
          "imapflow",
          "@modelcontextprotocol",
          "ajv",
          "@xmldom",
          "/apps/server/src/app.ts",
          "/apps/server/src/apps-site",
          "/apps/server/src/operator/",
        ];
        const hits = Object.fromEntries(forbidden.map((p) => [p, loaded.filter((k) => k.includes(p)).length]));
        console.log(JSON.stringify(hits));`,
      ],
      { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited, err).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({
      imapflow: 0,
      "@modelcontextprotocol": 0,
      ajv: 0,
      "@xmldom": 0,
      "/apps/server/src/app.ts": 0,
      "/apps/server/src/apps-site": 0,
      "/apps/server/src/operator/": 0,
    });
  }, 30_000);
});
