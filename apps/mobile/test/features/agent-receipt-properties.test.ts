import { expect, test } from "bun:test";
import type { MessageReceipt, ReceiptPhase, SteerPhase } from "@dougbot/client";
import {
  markOf,
  markRowId,
  receiptLine,
  receiptMessageId,
  receiptRows,
  receiptShows,
} from "../../src/features/chat/agent-receipts";
import { message } from "./fixtures";

const phases: ReceiptPhase[] = [
  "seen",
  "picked",
  "claimed",
  "waiting",
  "asking",
  "outage",
  "queued",
  "away",
  "plan",
  "budget",
  "line",
  "handled",
  "passed",
  "canceled",
  "failed",
  "no_ai",
];
const lineOnly = new Set(["outage", "queued", "away", "plan", "budget", "failed", "no_ai"]);

test("e7c8f13729, bcee484c8b, a7bf062456: steering precedes read faces and routing marks, waiting has none", () => {
  const states: SteerPhase[] = ["waiting", "now", "delivered", "held", "read", "resolved"];
  for (const phase of phases)
    for (const seen of ["reader", null])
      for (const picking of [true, false]) {
        const receipt: MessageReceipt = { agents: [["a", phase]], routed: !picking, picking: picking || undefined };
        for (const state of states) {
          const mark = markOf({ agentId: "a", runId: "r", state }, seen, receipt);
          if (state === "waiting") expect(mark).toBeNull();
          else expect(mark?.kind).toBe("steer");
        }
        const mark = markOf(null, seen, receipt);
        if (seen) expect(mark).toEqual({ kind: "seen", personId: seen });
        else if (picking)
          expect(mark).toMatchObject({ kind: "agents", mark: "clock", label: { key: "receipts.picking" } });
        else expect(mark?.kind ?? null).toBe(lineOnly.has(phase) ? null : "agents");
      }
});

test("c392d83935: a grouped mark walks back only within the turn when neither face nor bubble can hold it", () => {
  for (let n = 1; n <= 10; n++)
    for (const faces of [true, false])
      for (const bubbles of [true, false])
        for (const body of ["", "text"])
          for (const choiceReply of [true, false]) {
            const turn = Array.from({ length: n }, (_, i) => ({
              kind: "message",
              grouped: i > 0,
              message: message({ id: String(i), body, meta: { choiceReply } }),
            }));
            const rows = [{ kind: "message", message: message({ id: "prior" }) }, { kind: "break" }, ...turn];
            const own = faces || (bubbles && body !== "" && !choiceReply);
            expect(markRowId(rows, String(n - 1), { faces, bubbles })).toBe(own ? String(n - 1) : "0");
            expect(markRowId(rows, "missing", { faces, bubbles })).toBeNull();
          }
});

test("28bab21f4a: a later handoff yields to a person's actionable receipt", () => {
  for (const phase of phases)
    for (const n of [1, 3, 10]) {
      const handoffs = Array.from({ length: n }, (_, i) =>
        message({ id: String(i), author: { type: "agent", id: "a" }, mentionedAgentIds: ["b"] }),
      );
      const r: MessageReceipt = { agents: [["a", phase]], routed: true };
      const rows = [message({ id: "mine" }), ...handoffs];
      expect(receiptMessageId(rows, { mine: r })).toBe(lineOnly.has(phase) ? "mine" : String(n - 1));
      expect(receiptShows(receiptLine(r), true)).toBe(phase === "failed" || phase === "no_ai");
      for (const reacted of [[], ["a"]])
        expect(receiptRows({ ...r, referenced: ["a"] }, reacted)).toEqual([
          { agentId: "a", phase: reacted.length ? "reacted" : phase === "seen" ? "referenced" : phase },
        ]);
    }
});
