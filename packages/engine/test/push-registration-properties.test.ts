import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import { deliverPush, pushQuote, registerPushDevice, unregisterPushDevice } from "../src/push";
import { addUser, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { pushDevices, sessions } = schema;

// 738cf3a18b. A rolling deployment must work on both sides of the change in token uniqueness.
test.each(["token", "account"])("registration keeps only active owners under %s uniqueness", async (unique) => {
  const { db, owner } = await setup();
  if (unique === "account") {
    await db.execute(sql`alter table push_devices drop constraint push_devices_token_unique,
      add unique (user_id, token)`);
  }
  const ids = [owner.id, (await addUser(db, "ana")).id, (await addUser(db, "bia")).id];
  const token = "shared-phone";
  let owners = new Map<string, string>();
  for (let mask = 0; mask < 1 << ids.length; mask++) {
    const sharedWith = ids.filter((_, i) => mask & (1 << i));
    for (const userId of ids) {
      const locale = mask % 2 ? "en" : "pt-BR";
      expect(await registerPushDevice(db, userId, { token, platform: "ios", sharedWith, locale })).toBe(true);
      owners = new Map([...owners].filter(([id]) => unique === "account" && sharedWith.includes(id)));
      owners.set(userId, locale);
      const rows = await db
        .select({ userId: pushDevices.userId, locale: pushDevices.locale })
        .from(pushDevices)
        .where(eq(pushDevices.token, token));
      expect(rows.map((r) => [r.userId, r.locale]).sort()).toEqual([...owners].sort());
    }
  }
  for (const id of ids) {
    expect(await unregisterPushDevice(db, id, token)).toBe(owners.delete(id));
  }
});

test("8a5288e716 only a live session of this account can own a browser subscription", async () => {
  const { db, owner } = await setup();
  const other = await addUser(db, "ana");
  const now = new Date();
  const endpoint = "https://push.example.org/subscription";
  await registerPushDevice(db, owner.id, { token: "phone", platform: "android", locale: "en" }, now);
  for (const userId of [owner.id, other.id]) {
    for (const delta of [-1, 0, 1]) {
      const sessionId = crypto.randomUUID();
      await db.insert(sessions).values({ id: sessionId, token: sessionId, userId, expiresAt: new Date(+now + delta) });
      const input = {
        platform: "web" as const,
        endpoint,
        keys: { auth: "test", p256dh: "test" },
        sessionId,
        locale: "en",
      };
      const allowed = userId === owner.id && delta > 0;
      expect(await registerPushDevice(db, owner.id, input, now)).toBe(allowed);
      const devices = () =>
        db.select({ token: pushDevices.token }).from(pushDevices).where(eq(pushDevices.userId, owner.id));
      expect((await devices()).map((d) => d.token).sort()).toEqual(allowed ? [endpoint, "phone"] : ["phone"]);
      await db.delete(sessions).where(eq(sessions.id, sessionId));
      expect(await registerPushDevice(db, owner.id, input, now)).toBe(false);
      expect(await devices()).toEqual([{ token: "phone" }]);
    }
  }
});

// b4d3de38de. The server's fallback and tool descriptions may never become the user's quote.
test("push quotes keep only the author's fragment across interruption formats and server bodies", () => {
  for (const text of ["", "hello", "  ", "🧵\nFalta um passo", "_before_\n\n**after**"]) {
    for (const bodyCode of [undefined, "calendar_proposal"]) {
      for (const tools of [[], ["run_code"], ["send", "review"]]) {
        const expected = bodyCode ? null : text || null;
        const fallback = `${text}\n\nTool history: ${tools.join(", ")}`;
        expect(pushQuote({ text: fallback, meta: { bodyCode, brainInterrupted: { text, tools } } })).toBe(expected);
        expect(pushQuote({ text: fallback, meta: { bodyCode, interrupted: { text } } })).toBe(expected);
        expect(
          pushQuote({
            text: fallback,
            meta: { bodyCode, brainInterrupted: { text, tools }, interrupted: { text: "legacy" } },
          }),
        ).toBe(expected);
        expect(pushQuote({ text, meta: { bodyCode } })).toBe(bodyCode ? null : text);
      }
    }
  }
});

// b3643f334a. Unsupported platforms do not veto a retry. A single successful delivery does.
test("all pairs of phone responses preserve retry, device removal and failure counts", async () => {
  const { db, org, owner } = await setup();
  const [item] = await db
    .insert(schema.notifications)
    .values({ orgId: org.id, userId: owner.id, kind: "agent_question", waiting: true, groupKey: "ask:1" })
    .returning();
  if (!item) throw Error("missing question");
  const states = ["ok", "retry", "refused", "skipped", "gone"];
  const platforms = ["ios", "android"] as const;
  for (const left of states)
    for (const right of states) {
      const outcomes = [left, right];
      await db.delete(pushDevices).where(eq(pushDevices.userId, owner.id));
      await db.insert(pushDevices).values(
        platforms.map((platform) => ({
          userId: owner.id,
          token: platform,
          platform,
          locale: "en",
        })),
      );
      const delivery = deliverPush(
        {
          db,
          push: {
            id: "test",
            send: async (messages) =>
              messages.map(({ to }) => {
                const status = to === "ios" ? left : right;
                return {
                  token: to,
                  ok: status === "ok",
                  unregistered: status === "gone",
                  retryable: status === "retry",
                  skipped: status === "skipped",
                };
              }),
          },
        },
        item.id,
      );
      const sent = outcomes.filter((s) => s === "ok").length;
      const failed = outcomes.filter((s) => s === "retry" || s === "refused").length;
      const removed = outcomes.filter((s) => s === "gone").length;
      if (!sent && failed && !outcomes.includes("refused"))
        await expect(delivery).rejects.toMatchObject({ retryable: true });
      else expect(await delivery).toEqual({ sent, failed, removed });
      const kept = await db.select().from(pushDevices).where(eq(pushDevices.userId, owner.id));
      expect(kept.map((d) => d.platform).sort()).toEqual(platforms.filter((_, i) => outcomes[i] !== "gone").sort());
    }
});
