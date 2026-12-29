import { expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import { enableCaches, messageView, publishMessageCreated } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp } from "./harness";

test("6acc7748e9: after is exclusive at the precision of returned message timestamps", async () => {
  const t = await createTestServer();
  try {
    const owner = browser(t);
    await signUp(owner, "reader@example.com");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const url = `/api/app/organizations/${orgId}/channels/${channelId}/messages`;
    const start = Math.ceil(Date.now() / 1000) * 1000 + 999;
    const anchor = new Date(start).toISOString();
    const offsets = [-1000, -1, 0, 1, 499, 999, 1000, 1001, 1999, 2000, 3000];
    const rows = offsets.map((us) => ({ id: Bun.randomUUIDv7(), us, ms: start + Math.floor(us / 1000) }));
    await t.db.insert(schema.messages).values(
      [...rows].reverse().map(({ id, us }) => ({
        orgId,
        channelId,
        id,
        authorType: "agent" as const,
        authorAgentId: agentId,
        body: String(us),
        createdAt: sql`${anchor}::timestamptz + ${us}::int * interval '1 microsecond'`,
      })),
    );
    for (const cursor of [start - 1, start, start + 1, start + 2, start + 3]) {
      for (const limit of [1, 3, 20]) {
        const after = new Date(cursor).toISOString();
        const res = await owner(`${url}?after=${encodeURIComponent(after)}&limit=${limit}`);
        expect(res.status).toBe(200);
        const { messages } = (await res.json()) as { messages: { id: string; createdAt: string }[] };
        expect(messages.map((m) => [m.id, m.createdAt])).toEqual(
          rows
            .filter((r) => r.ms > cursor)
            .slice(0, limit)
            .map((r) => [r.id, new Date(r.ms).toISOString()]),
        );
      }
    }
  } finally {
    await t.close();
  }
});

test("a1594d8452: reopening a sliding page preserves generation details and the exact message JSON for each viewer", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  try {
    const owner = browser(t);
    await signUp(owner, "reader@example.com");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const peer = await joinByInvitation(t, owner, orgId, "other@example.com");
    const base = `/api/app/organizations/${orgId}`;
    const url = `${base}/channels/${channelId}/messages`;
    const form = new FormData();
    form.set("file", new File(["test"], "frame.txt", { type: "text/plain" }));
    form.set("channelId", channelId);
    const upload = await t.app.request(`${base}/artifacts/files`, {
      method: "POST",
      headers: { cookie: owner.cookie(), origin: ORIGIN },
      body: form,
    });
    expect(upload.status).toBe(201);
    const { id: artifactId } = (await upload.json()) as { id: string };
    const model = 'model "α"';
    await t.db.insert(schema.mediaGenerations).values({
      id: crypto.randomUUID(),
      orgId,
      kind: "image",
      model,
      prompt: "frame",
      credits: 12,
      status: "succeeded",
      agentId,
      artifactId,
    });
    await t.db.insert(schema.messages).values(
      Array.from({ length: 101 }, (_, i) => ({
        id: Bun.randomUUIDv7(),
        orgId,
        channelId,
        authorType: "agent" as const,
        authorAgentId: agentId,
        body: String(i),
        createdAt: new Date(Date.now() - 100000 + i),
      })),
    );
    enableCaches();
    const pages = async (cached: boolean, expected: string) => {
      const result = [];
      for (const viewer of [owner, peer])
        for (const include of ["", "&include=cards"]) {
          const path = `${url}?limit=100${include}`;
          const response = await viewer(path);
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type")).toContain("application/json");
          const raw = await response.text();
          const page = JSON.parse(raw);
          expect(raw).toBe(JSON.stringify(page));
          expect(page.messages).toHaveLength(100);
          expect(page.messages.at(-1).body).toBe(expected);
          if (include)
            expect(page.cards.artifacts.find((a: { id: string }) => a.id === artifactId)?.generation).toMatchObject({
              model,
              credits: 12,
            });
          else expect(page.cards).toBeUndefined();
          if (cached) {
            const again = await viewer(path);
            expect(again.headers.get("x-cache")).toBe("HIT");
            expect(await again.text()).toBe(raw);
          }
          result.push(raw);
        }
      return result;
    };
    let id = "";
    for (const body of ['escapes "\\ \n <b> & 🗺️', "unicode \u2028,\u2029 end", "x".repeat(2049)]) {
      const res = await owner(url, { json: { body, ...(!id ? { attachments: [artifactId] } : {}) } });
      expect(res.status).toBe(201);
      id = ((await res.json()) as { id: string }).id;
      await pages(true, body);
    }
    const body = 'updated "same id"';
    const [row] = await t.db.update(schema.messages).set({ body }).where(eq(schema.messages.id, id)).returning();
    if (!row) throw Error("missing post");
    await publishMessageCreated(t.adapters.pubsub, messageView(row), { activity: false });
    const cached = await pages(true, body);
    enableCaches(false);
    expect(await pages(false, body)).toEqual(cached);
  } finally {
    enableCaches(false);
    await t.close();
  }
}, 30000);
