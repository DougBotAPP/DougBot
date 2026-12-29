import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { ApiClient } from "../src/api/client";
import { keys } from "../src/api/keys";
import { cacheMessageWork, type OlderPages, reconcileChannelWorks, refreshWorkAnchor } from "../src/api/queries";
import type { ActiveRun, Message, WorkView } from "../src/api/types";
import { LiveQueryClient } from "../src/lib/live-query-client";
import {
  blockedText,
  canStopWork,
  stripWorks,
  workChatLine,
  workContinuable,
  workEndBody,
  workFocus,
  workLine,
} from "../src/lib/long-work";

const startedAt = "2026-04-04T10:00:00.000Z";
const askedAt = Date.parse(startedAt) + 3000;
const work = (id: string, over: Partial<WorkView> = {}): WorkView => ({
  id,
  agentId: "a",
  channelId: "c",
  title: id,
  status: "live",
  state: "working",
  how: "agent",
  anchorMessageId: `m${id}`,
  threadId: "home",
  homeThreadId: "home",
  runId: `r${id}`,
  requestedByUserId: "owner",
  startedAt,
  finishedAt: null,
  nextUpdateAt: null,
  estimateAt: null,
  lastUpdate: { text: "news", at: startedAt, seq: 1 },
  question: null,
  plan: [],
  issue: null,
  resultMessageId: null,
  queuePosition: null,
  pausedUntil: null,
  canceledByUserId: null,
  errorCode: null,
  ...over,
});
const anchor = (longWork: WorkView, createdAt = startedAt): Message => ({
  id: longWork.anchorMessageId,
  channelId: "c",
  author: { type: "agent", id: "a" },
  createdAt,
  threadId: longWork.homeThreadId,
  body: "",
  agentRunId: null,
  mentionedAgentIds: [],
  longWork,
});
const done = (w: WorkView): WorkView => ({ ...w, status: "done", state: null });
const channel = keys.messages("o", "c");
const older = keys.olderPages("o", "c");
const thread = keys.thread("o", "c", "home");
const pageApi = (messages: ApiClient["chat"]["messages"]) => ({ chat: { messages } }) as ApiClient;

test("reconciliation reads identical pages once and publishes each changed copy once", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const n of [1, 2, 20, 200])
      for (const groups of [1, 3]) {
        const qc = new Client();
        const rows = Array.from({ length: n }, (_, i) =>
          anchor(work(String(i), { homeThreadId: `h${i % groups}` }), new Date(1000 * i).toISOString()),
        );
        const expected = rows.map((m) => anchor(done(m.longWork as WorkView), m.createdAt));
        const seen: string[] = [];
        const api = pageApi(async (o, c, options) => {
          const id = options?.threadId;
          if (o !== "o" || c !== "c" || !id || options.limit !== 200) throw Error("unexpected query");
          seen.push(id);
          return expected.filter((m) => m.threadId === id).reverse();
        });
        qc.setQueryData(channel, rows);
        qc.setQueryData(older, { pages: rows, done: false });
        const other = keys.messages("elsewhere", "c");
        qc.setQueryData(other, rows);
        let writes = 0;
        qc.getQueryCache().subscribe((e) => {
          if (e.type === "updated" && e.action.type === "success") writes++;
        });
        expect(await reconcileChannelWorks(api, qc, "o", "c", [], askedAt)).toBe(true);
        expect(qc.getQueryData(channel)).toEqual(expected);
        expect(qc.getQueryData(older)).toEqual({ pages: expected, done: false });
        expect(qc.getQueryData(other)).toBe(rows);
        expect(seen).toEqual([...new Set(rows.map((m) => String(m.threadId)))]);
        expect(writes).toBe(2 * Math.min(n, groups));
        expect(await reconcileChannelWorks(api, qc, "o", "c", [], askedAt)).toBe(false);
        qc.clear();
      }
});

test("d6ceebb855: active runs, the two second grace period and continuations survive a shared page", async () => {
  for (const delta of [-2001, -2000, -1999, 0, 5000]) {
    const qc = new LiveQueryClient();
    const w = work("candidate", { startedAt: new Date(askedAt + delta).toISOString() });
    const other = work("continued");
    const newer = { ...other, runId: "new" };
    const running = work("running");
    const rows = [w, other, running].map((w) => anchor(w));
    qc.setQueryData(thread, rows);
    const api = pageApi(async () => {
      cacheMessageWork(qc, "o", "c", newer);
      return [w, other, running].map((w) => anchor(done(w)));
    });
    expect(await reconcileChannelWorks(api, qc, "o", "c", [{ runId: running.runId } as ActiveRun], askedAt)).toBe(
      delta < -2000,
    );
    expect(qc.getQueryData(thread)).toEqual([anchor(delta < -2000 ? done(w) : w), anchor(newer), anchor(running)]);
    qc.clear();
  }
});

test("a previous account's page or run result cannot close a work in a replacement session", async () => {
  for (const phase of ["page", "run"])
    for (const sameUser of [true, false]) {
      const qc = new QueryClient();
      const w = work("w");
      const enter = (user: string) => {
        qc.clear();
        qc.setQueryData(keys.me, { user: { id: user } });
        qc.setQueryData(thread, [anchor(w)]);
      };
      enter("first");
      const replace = () => enter(sameUser ? "first" : "second");
      const api = {
        chat: {
          messages: async () => {
            if (phase === "run") return [anchor(w)];
            replace();
            return [anchor(done(w))];
          },
        },
        agents: {
          run: async () => {
            replace();
            return { run: { status: "done" } };
          },
        },
      } as unknown as ApiClient;
      expect(await refreshWorkAnchor(api, qc, "o", w)).toBe(false);
      expect(qc.getQueryData(thread)).toEqual([anchor(w)]);
      qc.clear();
    }
});

test("the legacy fallback uses each missing run even if a different run lookup fails", async () => {
  for (const mode of ["missing", "live", "offline"]) {
    const qc = new QueryClient();
    const items = ["failed", "canceled", "done", "running", "error"].map((id) => work(id));
    qc.setQueryData(older, { pages: items.map((w) => anchor(w)), done: true });
    const calls: string[] = [];
    const api = {
      chat: {
        messages: async () => {
          if (mode === "offline") throw Error("offline");
          return mode === "live" ? items.map((w) => anchor(w)) : [];
        },
      },
      agents: {
        run: async (_: string, id: string) => {
          calls.push(id);
          if (id === "rerror") throw Error("offline");
          return { run: { status: id.slice(1), finishedAt: startedAt } };
        },
      },
    } as unknown as ApiClient;
    expect(await reconcileChannelWorks(api, qc, "o", "c", [], askedAt)).toBe(true);
    expect(calls.sort()).toEqual(items.map((w) => String(w.runId)).sort());
    expect(qc.getQueryData<OlderPages>(older)?.pages.map((m) => m.longWork?.status)).toEqual([
      "failed",
      "canceled",
      "done",
      "live",
      "live",
    ]);
    qc.clear();
  }
});

test("timeline reads never collide with thread ids or invalid timestamps", async () => {
  const qc = new QueryClient();
  const data = [startedAt, startedAt, new Date(10000).toISOString(), "invalid", ""].map((time, i) =>
    anchor(work(String(i), { homeThreadId: null }), time),
  );
  data.push(anchor(work("thread", { homeThreadId: String(Date.parse(startedAt)) })));
  qc.setQueryData(channel, data);
  const reads: string[] = [];
  const api = pageApi(async (_o, _c, options) => {
    reads.push(JSON.stringify(options));
    return data.map((m) => anchor(done(m.longWork as WorkView)));
  });
  expect(await reconcileChannelWorks(api, qc, "o", "c", [], askedAt)).toBe(true);
  expect(reads.map((s) => JSON.parse(s))).toEqual([
    { limit: 100 },
    { threadId: String(Date.parse(startedAt)), limit: 200 },
    { after: new Date(9990).toISOString(), limit: 20 },
  ]);
  qc.clear();
});

const t = ((key: string, p?: Record<string, unknown>) => {
  if (key === "agentPage.activity.errors.stuck") return "Sem progresso.";
  if (key.startsWith("agentPage.activity.errors.")) return "";
  if (p?.name) return `${key} ${p.name}`;
  return p?.why ? `${key} ${p.why}` : key;
}) as unknown as TFunction;
const ctx = {
  agentName: "Ada",
  locale: "pt-BR",
  now: new Date(askedAt),
  meId: "me",
  canStop: true,
  agentNameOf: (id: string) => (id === "hand" ? "Lodi" : null),
  nameOf: (id: string) => (id === "owner" ? "Maria" : null),
};

test("3f312c3739 and b3c0bc09f6: the stopping agent takes precedence and an ended work has no pending update or stop", () => {
  for (const status of ["canceled", "done", "failed"] as const)
    for (const canceledByAgentId of ["hand", "gone", null])
      for (const canceledByUserId of ["owner", "gone", null])
        for (const resultMessageId of [null, "report"]) {
          const w = work("w", { status, state: null, canceledByAgentId, canceledByUserId, resultMessageId });
          const line = workLine(t, w, ctx);
          expect([line.update, line.next, line.stop]).toEqual([null, null, null]);
          if (status === "canceled") {
            const name = canceledByAgentId
              ? canceledByAgentId === "hand"
                ? "Lodi"
                : null
              : canceledByUserId === "owner"
                ? "Maria"
                : null;
            expect(line.text).toBe(name ? `work.line.canceled ${name}` : "work.line.canceledAnon");
            expect(line.result).toBeNull();
          }
          expect(workFocus(w)).toBe(resultMessageId ?? w.anchorMessageId);
        }
});

test("125a2f2f5a: a failed provider call can continue even on the platform key and carries its prior continuation", () => {
  for (const status of ["failed", "done", "canceled", null])
    for (const errorCode of ["run.provider_limit", "run.provider_failure", "run.our_error", "run.failed", null])
      for (const provider of [null, "", "model"])
        for (const continuedRunId of [undefined, "second", 42]) {
          const end = { status, errorCode, errorParams: { provider }, continuedRunId };
          const allow =
            status === "failed" &&
            (errorCode === "run.provider_limit" ||
              errorCode === "run.provider_failure" ||
              (errorCode === "run.our_error" && provider === "model"));
          expect(workContinuable({ workEnd: end })).toEqual(
            allow ? { continuedRunId: typeof continuedRunId === "string" ? continuedRunId : null } : null,
          );
        }
});

test("eeec3b0c69 and 6539c11541: the waiting line quotes plain text and addresses the actual recipient", () => {
  for (const text of ["**Palavra**", "_Palavra_", "`Palavra`", "[Palavra](https://example.test)"])
    for (const requestedForUserId of ["me", "owner", null, undefined])
      for (const requestedByUserId of ["me", "owner"]) {
        const question = { text, messageId: "ask", requestedForUserId };
        const w = work("w", { state: "waiting_input", question, requestedByUserId, resultMessageId: "result" });
        const line = workLine(t, w, ctx);
        expect(line.question).toEqual({ ...question, text: "Palavra" });
        expect(line.update).toBeNull();
        const chat = workChatLine(t, w, { ...ctx, calm: false });
        const mine = (requestedForUserId ?? requestedByUserId) === "me";
        expect(chat.text).toBe(mine ? "work.chat.waitingYou" : "work.chat.waitingOther Maria");
        expect(chat.jumpMessageId).toBe("ask");
      }
});

test("861164c000: a known failure includes its localized reason and an unknown one never exposes a code", () => {
  for (const code of ["run.stuck", "stuck", "run.failed", "run.unknown", "", undefined])
    for (const lastUpdate of ["now", "", undefined]) {
      const known = code === "run.stuck" || code === "stuck";
      expect(blockedText(t, { reason: "failed", text: code })).toBe(
        known ? "work.blocked.failedWhy sem progresso" : "work.blocked.failed",
      );
      const body = workEndBody(t, "work_end_failed", {}, { errorCode: code, lastUpdate }, "fallback");
      const head = known ? "chat.body.work_end_failedWhy sem progresso" : "chat.body.work_end_failed";
      expect(body).toBe(lastUpdate ? `${head}\n\nwork.lastUpdate: now` : head);
    }
});

test("strip order is stable within priority, terminal rows disappear and missing identities cannot grant stop", () => {
  for (const me of ["me", "owner", null]) {
    const input = [
      work("a"),
      work("b", { state: "waiting_input", question: { text: "?", messageId: null, requestedForUserId: "me" } }),
      work("c", { state: "queued", status: "queued" }),
      work("d", { state: "waiting_approval" }),
      done(work("e")),
      work("f"),
    ];
    for (let i = 0; i < input.length; i++) {
      const rows = input.slice(i).concat(input.slice(0, i));
      const first = me === "owner" ? "d" : me === "me" ? "b" : "";
      const ids = rows.map((w) => w.id);
      expect(stripWorks(rows, me).map((w) => w.id)).toEqual(
        [
          ids.filter((id) => id === first),
          ids.filter((id) => id !== first && ["b", "d"].includes(id)),
          ids.filter((id) => ["a", "f"].includes(id)),
          ["c"],
        ].flat(),
      );
      expect(rows.map((w) => w.id)).toEqual(ids);
    }
    for (const ownerUserId of ["owner", null])
      for (const requestedByUserId of ["me", null])
        for (const canManage of [true, false]) {
          expect(canStopWork(work("w", { requestedByUserId }), { canManage, ownerUserId }, me)).toBe(
            canManage || (!!me && (me === ownerUserId || me === requestedByUserId)),
          );
        }
  }
});

test("waiting for input and unrecognized run statuses never count as a successful completion", async () => {
  for (const status of [
    "waiting_input",
    "waiting_approval",
    "running",
    "queued",
    "new_status",
    "done",
    "failed",
    "canceled",
  ]) {
    for (const withAnchor of [true, false]) {
      const qc = new QueryClient();
      const w = work("w", { state: "waiting_input" });
      qc.setQueryData(thread, [anchor(w)]);
      const api = {
        chat: { messages: async () => (withAnchor ? [anchor(w)] : []) },
        agents: { run: async () => ({ run: { status, finishedAt: startedAt } }) },
      } as unknown as ApiClient;
      const closed = ["done", "failed", "canceled"].includes(status);
      expect(await refreshWorkAnchor(api, qc, "o", w)).toBe(closed);
      expect(closed ? status : "live").toBe(qc.getQueryData<Message[]>(thread)?.[0]?.longWork?.status ?? "");
      qc.clear();
    }
  }
});

test("foreign work, channel and anchor references cannot redirect a page update", async () => {
  for (const n of [1, 3])
    for (const mismatch of [{ id: "other" }, { channelId: "other" }, { anchorMessageId: "other" }]) {
      const qc = new QueryClient();
      const rows = Array.from({ length: n }, (_, i) => anchor(work(String(i))));
      qc.setQueryData(thread, rows);
      const api = pageApi(async () =>
        rows.map((m) => ({ ...m, longWork: { ...done(m.longWork as WorkView), ...mismatch } })),
      );
      expect(await reconcileChannelWorks(api, qc, "o", "c", [], askedAt)).toBe(false);
      expect(qc.getQueryData(thread)).toBe(rows);
      qc.clear();
    }
});

test("forward pages cover nearby anchors and retry only missing timestamps, including after a failed read", async () => {
  for (const n of [2, 19, 20, 21, 49])
    for (const spacing of [1, 5, 25])
      for (const offline of [false, true]) {
        const qc = new LiveQueryClient();
        const time = (i: number) => new Date(Date.parse(startedAt) + 1000 * i).toISOString();
        const rows = Array.from({ length: n }, (_, i) =>
          anchor(work(String(i), { homeThreadId: null }), time(i * spacing)),
        );
        const expected = rows.map((m) => anchor(done(m.longWork as WorkView), m.createdAt));
        qc.setQueryData(channel, rows.toReversed());
        const seen: number[] = [];
        const api = pageApi(async (_o, _c, options) => {
          if (!options?.after || options.limit !== 20) throw Error("missing cursor");
          const start = (Date.parse(options.after) + 10 - Date.parse(startedAt)) / 1000;
          seen.push(start);
          if (offline && start === 0) throw Error("offline");
          return expected.filter((_, i) => i * spacing >= start && i * spacing < start + 20);
        });
        expect(await reconcileChannelWorks(api, qc, "o", "c", [], askedAt)).toBe(true);
        const result = expected.map((m, i) => (offline && !i ? rows[i] : m));
        expect(qc.getQueryData(channel)).toEqual(result.reverse());
        const cursors = rows.flatMap((_, i) =>
          i % 20 === 0 || (offline && i < 20) || (i % 20) * spacing >= 20 ? [i * spacing] : [],
        );
        expect(seen.sort((a, b) => a - b)).toEqual(cursors);
        qc.clear();
      }
});
