import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveRun } from "@dougbot/client";
import { createStreamsStore } from "@/realtime/context";

/** A file of the web app, as text: these parts need the whole channel around them to render. */
const source = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");

describe("a card holds its task, never the conversation (docs/adr/doug-0152-task-scoped-cards.md)", () => {
  test("a run held on a card isn't at work: a new message shows its own 'pensando…' at once", () => {
    for (const status of ["waiting_approval", "failed", "done", "thinking", "queued", "running"] as const)
      for (const direct of [false, true])
        for (const thread of ["root", "other", undefined])
          for (const channelId of ["c", "elsewhere"]) {
            const row: LiveRun = {
              runId: "prior",
              agentId: "ada",
              channelId,
              threadId: "root",
              triggerMessageId: "older",
              status,
              startedAt: 900,
            };
            const store = createStreamsStore({ runs: { prior: row }, finished: {} }, () => 1000);
            const busy =
              ["thinking", "queued", "running"].includes(status) && channelId === "c" && (direct || thread === "root");
            const fresh = busy ? ["bob"] : ["ada", "bob"];
            store.expect("c", "local", ["ada", "bob"], thread, direct);
            for (const id of ["local", "posted"]) {
              if (id === "posted") store.retarget("local", id);
              const { streams, receipts } = store.get();
              expect(streams.runs.prior).toBe(row);
              expect(
                Object.values(streams.runs)
                  .filter((r) => r.provisional)
                  .map((r) => r.agentId),
              ).toEqual(fresh);
              expect(receipts[id]?.agents).toEqual(fresh.map((agent) => [agent, "picked"]));
            }
            expect(store.sweep(30_000)).toEqual(["c"]);
            expect(store.get().receipts).toEqual({});
            expect(store.get().streams.runs).toEqual({ prior: row });
          }
  });

  test("replaying an old approval never claims the newer message's provisional row", () => {
    const store = createStreamsStore();
    const card = {
      type: "agent.run",
      channelId: "c",
      threadId: "root",
      runId: "card",
      agentId: "ada",
      status: "waiting_approval",
      triggerMessageId: "old",
    } as const;
    store.apply(card);
    store.expect("c", "new", ["ada"], "root");
    store.apply(card);
    const rows = () => Object.values(store.get().streams.runs);
    expect(rows().find((r) => r.provisional)?.triggerMessageId).toBe("new");
    store.apply({ ...card, runId: "second", status: "running", triggerMessageId: "new" });
    expect(rows().map((r) => [r.runId, r.triggerMessageId, r.status])).toEqual([
      ["card", "old", "waiting_approval"],
      ["second", "new", "thinking"],
    ]);
  });

  test("the bar says a waiting card and the work beside it, never one in place of the other", () => {
    const page = source("pages/ChannelPage.tsx");
    const bar = page.slice(page.indexOf("function ActivityBar("), page.indexOf("function InlineWorkLine("));
    // Both the waiting card's segment and the "what waits here" one count the agents at work.
    expect(bar.match(/t\("ask\.bar\.working", \{ count: working\.length \}\)/g)?.length).toBe(2);
    // Under the last message, the ask line and the work line are drawn side by side.
    expect(bar).toContain("askHere &&");
    expect(bar).toContain("(working.length > 0 || (calm && helped)) &&");
    expect(bar).not.toContain("longWorking");
  });

  test("calm chat's question is answered on the card in words, and the hint says only a quote answers it", () => {
    const cards = source("components/ChatCards.tsx");
    const calm = cards.slice(cards.indexOf("function CalmQuestion("), cards.indexOf("export function SecretCard("));
    expect(calm).toContain('t(choices.length > 0 ? "ask.otherAnswer" : "question.answer")');
    expect(calm).toContain("{write.field}");
    expect(calm).toContain('{t("question.answerHere")}');
    expect(cards).not.toContain("question.orAnswerInChat");
  });
});
