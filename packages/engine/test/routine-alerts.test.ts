import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import { drainOutbox, runRoutineNow } from "../src";
import { routineAlertsOf } from "../src/hand-off";
import { clearChannelNotifications, markNotificationDone } from "../src/notifications";
import { alertDueLater, alertDueSoon, pushWorthy } from "../src/push";
import { alertRefLine, alertRefOf, replyRoutineAlert } from "../src/routine-alerts";
import { listWaiting } from "../src/waiting";
import { type Fixture, setup } from "./fixtures";
import { channelRoutine, messagesIn, routineDeps } from "./routine-fixtures";

/**
 * What a routine found that needs a person goes to Início as an alert, never into the chat
 * (docs/adr/doug-0165-routine-alerts.md).
 */

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const isRoutine = (req: ModelRequest) => (req.tools ?? []).some((t) => t.name === "hand_off");
const seen = (req: ModelRequest) => JSON.stringify(req.messages);

const EMPTY_WEEK = { key: "empty-week", title: "A semana está sem posts", text: "6 prontos esperam aprovação." };
const TESTS = { key: "test-posts", title: "2 posts de teste em 31/12", text: "Iriam ao ar às 23h30." };

/** Each routine run hands off the next list of `runs`; the run after `hand_off` just finishes. */
async function withRuns(runs: unknown[][], message?: string) {
  let at = 0;
  const briefs: string[] = [];
  f = await setup({
    handOff: true,
    reply: (req) => {
      if (!isRoutine(req)) return { chunks: ["A conversation run should not have run."] };
      if (seen(req).includes('"hand_off"') && /Nothing was posted in the chat|"Posted/.test(seen(req)))
        return { chunks: ["Conferi a fila."] };
      briefs.push(JSON.stringify(req));
      const alerts = runs[at++] ?? [];
      return { chunks: [], toolUses: [{ name: "hand_off", input: { alerts, ...(message ? { message } : {}) } }] };
    },
  });
  const routine = await channelRoutine(f, { name: "Conferência da fila", prompt: "Confira a fila de posts." });
  const run = async () => {
    await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);
  };
  const alerts = () =>
    f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.kind, "routine_alert")));
  return { routine, run, alerts, briefs };
}

describe("a routine's alerts", () => {
  test("reach its creator on Início, waiting, and nothing is posted in the chat", async () => {
    const { routine, run, alerts } = await withRuns([[EMPTY_WEEK]]);
    await run();
    expect(await messagesIn(f, f.general.id)).toEqual([]);
    const [row] = await alerts();
    expect(row?.userId).toBe(f.owner.id);
    expect(row?.waiting).toBe(true);
    expect(row?.groupKey).toBe(`routine-alert:${routine.id}:empty-week`);
    expect(row?.latest).toEqual({ title: EMPTY_WEEK.title, text: EMPTY_WEEK.text });
    expect(row?.source).toMatchObject({ routineId: routine.id, label: "Conferência da fila" });
    const [ran] = await f.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, routine.id));
    expect(ran?.status).toBe("reported");
    expect(ran?.messageId).toBeNull();
  });

  test("the next run reads what is open, keeps what it lists again and resolves what it left out", async () => {
    const { run, alerts, briefs } = await withRuns([[EMPTY_WEEK, TESTS], [EMPTY_WEEK], []]);
    await run();
    expect((await alerts()).filter((a) => !a.doneAt)).toHaveLength(2);
    await run();
    expect(briefs[1]).toContain("Open on Início now");
    expect(briefs[1]).toContain("test-posts");
    const second = await alerts();
    expect(second.find((a) => a.groupKey.endsWith("test-posts"))?.doneAt).not.toBeNull();
    // Found again with the same words: the same row, not read again or counted twice.
    const kept = second.find((a) => a.groupKey.endsWith("empty-week"));
    expect(kept?.doneAt).toBeNull();
    expect(kept?.count).toBe(1);
    await run();
    expect((await alerts()).every((a) => a.doneAt !== null)).toBe(true);
  });

  test("one a person resolved stays resolved while the routine says the same", async () => {
    const { run, alerts } = await withRuns([[EMPTY_WEEK], [], [EMPTY_WEEK]]);
    await run();
    const [row] = await alerts();
    await markNotificationDone({ db: f.db }, f.owner.id, f.org.id, row?.id ?? "", true);
    await run();
    await run();
    expect((await alerts()).filter((a) => !a.doneAt)).toEqual([]);
  });

  test("records runId, resolves valid refs, drops invalid refs, and replies in the agent's DM with alertRef preserved across runs", async () => {
    const WITH_CARD = {
      key: "x-profile-404",
      title: "Trocar o perfil do X nos dois links?",
      text: "O @dougbot_app retorna 404 no rodapé e no MCP.",
      ref: { kind: "url", url: "https://x.com/dougbotapp", label: "Perfil do X" },
      card: {
        kind: "diff",
        before: { title: "@dougbot_app", detail: "Perfil não encontrado (404)" },
        after: { title: "@dougbotapp", detail: "Conta conectada pela equipe" },
        primary_action: "Corrigir nos dois links",
        where_label: "Site e MCP",
      },
    };
    const UPDATED_CARD = { ...WITH_CARD, text: "Ainda aguardando confirmação do @ oficial." };
    const { run, alerts, briefs } = await withRuns([[WITH_CARD], [UPDATED_CARD]]);
    await run();
    const [row] = await alerts();
    expect(row).toBeDefined();
    const src = (row?.source ?? {}) as Record<string, unknown>;
    const lat = (row?.latest ?? {}) as Record<string, unknown>;
    expect(src.runId).toBeTruthy();
    expect(src.url).toBe("https://x.com/dougbotapp");
    expect(src.refLabel).toBe("Perfil do X");
    expect(lat.card).toMatchObject({ kind: "diff" });

    // Reply goes to the person's DM with the agent via postPersonMessage, keeping the alert open.
    const replied = await replyRoutineAlert({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, row?.id ?? "", {
      text: "Pode trocar para @dougbotapp nos dois lugares.",
    });
    expect(replied.notification.doneAt).toBeNull();
    expect(replied.notification.latest.reply?.text).toContain("@dougbotapp");

    const [dmMsg] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, replied.messageId));
    expect(dmMsg?.channelId).toBe(replied.channelId);
    const parsedRef = alertRefOf(dmMsg?.meta);
    expect(parsedRef).toMatchObject({ key: "x-profile-404", title: WITH_CARD.title });
    expect(alertRefLine(dmMsg?.meta)).toContain("x-profile-404");

    // Next routine run sees the person's reply in its brief and preserves latest.reply on update.
    await run();
    expect(briefs[1]).toContain("person replied");
    expect(briefs[1]).toContain("@dougbotapp");
    const [afterUpdate] = await alerts();
    const updatedLatest = (afterUpdate?.latest ?? {}) as Record<string, unknown>;
    expect(updatedLatest.reply).toMatchObject({
      messageId: replied.messageId,
      channelId: replied.channelId,
    });
  });
});

describe("hand_off's alerts ref & card sanitization", () => {
  test("drops non-https URLs and keeps structured card safely bounded", () => {
    const parsed = routineAlertsOf([
      {
        key: "bad-url",
        title: "Link inseguro",
        text: "Checar",
        ref: { kind: "url", url: "javascript:alert(1)" },
        card: { kind: "budget", current: "R$ 3.400", proposed: "R$ 2.700", series: [3400, 3200, 2700] },
      },
    ]);
    expect("alerts" in parsed).toBe(true);
    if ("alerts" in parsed) {
      expect(parsed.alerts?.[0]?.ref).toBeUndefined();
      expect(parsed.alerts?.[0]?.card).toMatchObject({ kind: "budget", current: "R$ 3.400", proposed: "R$ 2.700" });
    }
  });
});

describe("where an alert opens (addendum 2026-12-16)", () => {
  const said = "A semana está sem posts: 6 prontos esperam aprovação.";
  const placeOf = (row: { source: object } | undefined) => {
    const { channelId, threadId, messageId, dmId } = (row?.source ?? {}) as Record<string, string | undefined>;
    return { channelId, threadId, messageId, dmId };
  };
  const NOWHERE = { channelId: undefined, threadId: undefined, messageId: undefined, dmId: undefined };

  test("the message the same run posted; one already open takes it too, with nothing said twice", async () => {
    const { routine, run, alerts } = await withRuns([[EMPTY_WEEK], [EMPTY_WEEK]], said);
    await run();
    const [first] = await messagesIn(f, f.general.id);
    const [row] = await alerts();
    expect(placeOf(row)).toEqual({ ...NOWHERE, channelId: f.general.id, messageId: first?.id });
    // Filed by a run that posted nothing: the next one that says the same gives it its message.
    await f.db.update(schema.notifications).set({ source: { routineId: routine.id } });
    await run();
    const [again] = await alerts();
    expect(placeOf(again).messageId).toBe(first?.id);
    expect(again?.count).toBe(1);
    expect(again?.updatedAt).toEqual(row?.updatedAt as Date);
  });

  test("nowhere when the run posted nothing", async () => {
    const { run, alerts } = await withRuns([[EMPTY_WEEK]]);
    await run();
    expect(placeOf((await alerts())[0])).toEqual(NOWHERE);
  });

  test("leaving the channel keeps the alert and drops its link", async () => {
    const { run, alerts } = await withRuns([[EMPTY_WEEK]], said);
    await run();
    expect(placeOf((await alerts())[0]).channelId).toBe(f.general.id);
    await clearChannelNotifications({ db: f.db }, f.org.id, f.owner.id, f.general.id);
    const [row] = await alerts();
    expect(row?.source).toMatchObject({ label: "Conferência da fila" });
    expect(placeOf(row)).toEqual(NOWHERE);
    const { items } = await listWaiting({ db: f.db }, f.owner.id, f.org.id);
    expect(items.map((i) => i.question)).toEqual([EMPTY_WEEK.title]);
  });

  test("a channel the person can't read any more leaves only the words", async () => {
    const { run } = await withRuns([[EMPTY_WEEK]], said);
    await run();
    await f.db.update(schema.channels).set({ archivedAt: new Date() }).where(eq(schema.channels.id, f.general.id));
    const { items } = await listWaiting({ db: f.db }, f.owner.id, f.org.id);
    expect(items).toHaveLength(1);
    expect(placeOf(items[0])).toEqual(NOWHERE);
  });
});

describe("hand_off's alerts", () => {
  test("are cleaned: plain keys, each once, a day as noon UTC", () => {
    expect(routineAlertsOf(undefined)).toEqual({ alerts: undefined });
    expect(routineAlertsOf([])).toEqual({ alerts: [] });
    expect(routineAlertsOf([{ key: " Semana Vazia ", title: " Sem posts ", due_at: "2026-12-10" }])).toEqual({
      alerts: [{ key: "semana-vazia", title: "Sem posts", dueAt: "2026-12-10T12:00:00.000Z" }],
    });
    expect(
      "error" in
        routineAlertsOf([
          { key: "a", title: "x" },
          { key: "A", title: "y" },
        ]),
    ).toBe(true);
    expect("error" in routineAlertsOf([{ key: "a", title: "x", due_at: "amanhã" }])).toBe(true);
    expect("error" in routineAlertsOf([{ key: "a" }])).toBe(true);
  });
});

describe("an alert on the phone", () => {
  const now = new Date("2026-12-09T11:00:00Z");
  const row = (latest: Record<string, unknown>) => ({
    kind: "routine_alert",
    waiting: true,
    readAt: null,
    doneAt: null,
    snoozedUntil: null,
    latest,
  });

  test("rings as the desktop does, but for a deadline still far off (doug-0165, addendum 2026-12-11)", () => {
    expect(alertDueSoon({ dueAt: "2026-12-10T12:00:00Z" }, now)).toBe(true);
    expect(alertDueSoon({ dueAt: "2026-12-12T12:00:00Z" }, now)).toBe(false);
    expect(alertDueSoon({}, now)).toBe(false);
    expect(alertDueLater({ dueAt: "2026-12-12T12:00:00Z" }, now)).toBe(true);
    expect(alertDueLater({ dueAt: "2026-12-10T12:00:00Z" }, now)).toBe(false);
    expect(alertDueLater({}, now)).toBe(false);
    expect(alertDueLater({ dueAt: "amanhã" }, now)).toBe(false);
    // No deadline: what the routine was asked to tell rings the phone, as its banner rings the desktop.
    expect(pushWorthy(row({ title: "Sem posts" }), now)).toBe(true);
    expect(pushWorthy(row({ title: "Sem posts", dueAt: "2026-12-10T12:00:00Z" }), now)).toBe(true);
    expect(pushWorthy(row({ title: "Sem posts", dueAt: "2026-12-12T12:00:00Z" }), now)).toBe(false);
    // The person's choice still wins: "Esperando você" off, nothing rings.
    expect(pushWorthy(row({ title: "Sem posts" }), now, { waiting: false })).toBe(false);
  });
});
