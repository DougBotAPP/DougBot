import { expect, test } from "bun:test";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import type { Agent, Approval, DougTemplateMember, Message, Proposal, TeamProposalCard } from "../src/api/types";
import { teamProposalOf } from "../src/lib/action-cards";
import { introCards, teamAnswered, teamWithoutRightHand, welcomeOpen } from "../src/lib/right-hand";
import { answerAfter, dougPickHandles, dougPickList, TEAM_UNDO_MS, teamUndoable } from "../src/lib/team-plan";
import {
  pendingApproval,
  type TeamWeekCard,
  type TeamWeekRow,
  teamWeekCardOf,
  teamWeekRowData,
  teamWeekRowState,
  teamWeekRowText,
  waitingNowOf,
  withWaitingNow,
} from "../src/lib/team-week";

const card = {
  kind: "team_week",
  forUserId: "reader",
  done: {},
  rows: [],
  stats: { waiting: 4 },
} as unknown as TeamWeekCard;
const id = pick(["__proto__", "constructor", "toString", "", "a", "b", "c"]);
const instant = "2026-03-05T12:00:00Z";
const live = { proposals: [], approvals: [] };

test("a reverse scan finds exactly the first successful human answer after the earliest matching question", () => {
  forAll(array(tuple(id, int(0, 4), pick(["person", "agent", "failed"]))), (items) => {
    const rows = items.map(
      ([id, n, who], i) =>
        ({
          id,
          createdAt: new Date(n).toISOString(),
          author: { type: who === "agent" ? "agent" : "person", id },
          local: who === "failed" ? "failed" : undefined,
          body: i % 4 ? String(i) : "",
        }) as Message,
    );
    for (const page of [rows, rows.slice(1), [...rows].reverse()]) {
      const sorted = [...page].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      for (const q of [null, "missing", ...new Set(page.map((m) => m.id))]) {
        const i = sorted.findIndex((m) => m.id === q);
        const first = sorted.slice(i + 1).find((m) => m.author.type === "person" && m.local !== "failed");
        expect(answerAfter(page, q)).toBe(q !== null && i < 0 ? null : (first?.body ?? null));
      }
    }
  });
});

test("answer lookup reads each timestamp only once per immutable page", () => {
  for (const n of [1, 24, 150, 500]) {
    let reads = 0;
    const page = Array.from({ length: n }, (_, i) => ({
      id: String(i),
      get createdAt() {
        reads++;
        return instant;
      },
      author: { type: "person" as const, id: "p" },
      body: String(i),
    }));
    for (let i = 0; i < n; i++) expect(answerAfter(page, String(i))).toBe(i === n - 1 ? null : String(i + 1));
    expect(reads).toBe(n);
  }
});

test("e8ce31fc64 — skipping wins over applying, and every original wait counts until the last disappears", () => {
  forAll(tuple(id, array(id), array(id)), ([key, ids, remaining]) => {
    const row: TeamWeekRow = { kind: "waiting", id: key, ids, count: ids.length, agentId: null, since: instant };
    const recorded = { [key]: { byUserId: "u", at: instant } };
    for (const done of [{}, recorded])
      for (const skipped of [undefined, {}, recorded]) {
        for (const waiting of [undefined, remaining, remaining.map((id) => ({ id }))]) {
          const open = !waiting || ids.some((id) => remaining.includes(id));
          expect(teamWeekRowState({ ...card, done, skipped }, row, { ...live, waiting })).toBe(
            skipped === recorded ? "skipped" : done === recorded ? "done" : open ? "open" : "done",
          );
        }
      }
  });
});

test("approval navigation and state agree on the first pending ID in row order, including repeated IDs", () => {
  for (const n of [0, 1, 23, 24, 25, 100])
    for (const pending of [true, false]) {
      const approvals = Array.from(
        { length: n },
        (_, i) => ({ id: String(i % 12), status: (i === 1 && pending) || i >= 8 ? "pending" : "approved" }) as Approval,
      );
      for (const ids of [["1", "9"], ["9", "1"], ["missing", "0"], ["missing"]]) {
        const row: TeamWeekRow = { kind: "approvals", id: "r", agentId: "a", approvalIds: ids, since: instant };
        const next = ids.find((id) => approvals.find((a) => a.id === id)?.status === "pending");
        expect(pendingApproval(ids, approvals)).toBe(next);
        expect(teamWeekRowState(card, row, { ...live, approvals })).toBe(next === undefined ? "done" : "open");
        expect(teamWeekRowState(card, row, { ...live, approvals: undefined })).toBe("open");
      }
    }
});

test("the receipt and state refer to the same proposal, even on stale, missing and duplicate records", () => {
  const row: TeamWeekRow = { id: "r", kind: "retire", agentId: "a", proposalId: "p" };
  for (const status of ["pending", "refused", "accepted"])
    for (const stale of [false, true]) {
      const p = { id: "p", status, stale } as Proposal;
      const result = teamWeekRowData(card, row, { ...live, proposals: [p, { ...p, status: "accepted" }] });
      expect(result.proposal).toBe(p);
      expect(result.state).toBe(status === "accepted" ? "done" : status === "pending" && !stale ? "open" : "gone");
    }
  expect(teamWeekRowState(card, row, live)).toBe("open");
});

test("3681f77f5f — only today's daily card replaces both counts, including a known zero", () => {
  for (const period of ["day", "week", undefined] as const)
    for (const offset of [0, 7])
      for (const decisions of [null, 0, 1, 99]) {
        const now = new Date(instant);
        now.setDate(now.getDate() + offset);
        const count = waitingNowOf({ ...card, period }, instant, decisions, now);
        expect(count).toBe(!offset && period === "day" && decisions !== null ? decisions : 4);
        const rows = [
          { kind: "waiting", count: 4 },
          { kind: "routine", count: 7 },
        ];
        expect(withWaitingNow(rows, count).map((r) => r.count)).toEqual([count, 7]);
        expect(rows[0]?.count).toBe(4);
      }
});

test("35e1e7925d and 58e557c02f — the proposed model leads, the old one explains, both labels stay whole", () => {
  const t = ((_: string, o: unknown) => JSON.stringify(o)) as TFunction;
  for (const from of ["A", "Some model 4.1"])
    for (const to of ["B", "New model 2"])
      for (const prefix of ["", "Model "]) {
        const row: TeamWeekRow = { kind: "model", id: "p", proposalId: "p", agentId: "u", from, to };
        const names = {
          agent: () => "Ada",
          handle: () => null,
          channel: () => "",
          usd: () => "",
          join: () => "",
          since: () => "",
          model: (id: string) => prefix + id,
        };
        const text = teamWeekRowText(t, "en", row, names);
        expect(JSON.parse(text.title)).toEqual({ name: "Ada", to: (prefix + to).replaceAll(" ", "\u00a0") });
        expect(JSON.parse(text.line)).toEqual({ from: (prefix + from).replaceAll(" ", "\u00a0") });
      }
});

test("malformed collection rows never hide neighboring suggestions or change the leading order", () => {
  for (const broken of [
    null,
    {},
    { kind: "future", id: "f" },
    { id: "x", kind: "model", to: null },
    { id: "x", kind: "routine", hour: 99 },
    { id: "x", kind: "waiting" },
    { id: "x", kind: "stalled", steps: 12 },
    { id: "x", kind: "approvals", approvalIds: [] },
  ]) {
    const parsed = teamWeekCardOf({
      actionCard: {
        ...card,
        rows: [{ kind: "routine", id: "a", hour: 8 }, broken, { kind: "stuck", id: "s" }],
        moreRows: [{ kind: "waiting", id: "w", ids: [] }, broken, { kind: "routine", id: "b", hour: 12 }],
      },
    });
    expect(parsed?.rows.map((r) => r.id)).toEqual(["w", "s", "a", "b"]);
  }
});

test("266a6a4f57 — the lead owns its crew once and checked cards add only missing handles in material order", () => {
  for (const lead of ["constructor", "__proto__", "mark", "valueOf"])
    for (const n of [0, 1, 50])
      for (const known of [true, false]) {
        const crew = Array.from({ length: n }, (_, i) => String(i));
        const members = [
          { handle: "rh", rightHand: true },
          { handle: lead },
          ...crew.map((handle) => ({ handle, reportsTo: lead })),
        ] as DougTemplateMember[];
        const present = known ? [lead, "0"] : [];
        const list = dougPickList({ members, present, picks: {} }, "constructor");
        expect(list.members.map((m) => m.handle)).toEqual([lead]);
        const missing = [lead, ...crew].filter((h) => !present.includes(h));
        expect(list.checked).toEqual(missing.length ? [lead] : []);
        expect(dougPickHandles(list, new Set(list.checked))).toEqual(["rh", ...missing]);
      }
});

test("the receipt expires at exactly one day for the owner and for a team manager", () => {
  for (const state of ["pending", "creating", "created", "denied", "undone", "superseded"] as const)
    for (const admin of [false, true])
      for (const userId of ["creator", "other"])
        for (const delta of [-1, 0, 1]) {
          const card = { state, decidedAt: instant, decidedByUserId: "creator" } as TeamProposalCard;
          const now = Date.parse(instant) + TEAM_UNDO_MS + delta;
          expect(teamUndoable(card, { userId, admin }, now)).toBe(
            state === "created" && (userId === "creator" || admin) && delta < 0,
          );
        }
});

test("d6e9cea657 — a greeting suppresses the style question until the first non-failed answer after it", () => {
  for (const owner of [true, false]) {
    expect(welcomeOpen(undefined, owner)).toBe(!owner);
    for (const offset of [-1, 0, 1])
      for (const local of [undefined, "pending", "failed"] as const) {
        const greeting = {
          id: "g",
          createdAt: instant,
          meta: { bodyCode: "welcome_member" },
          author: { type: "agent", id: "a" },
          body: "?",
        };
        const response = {
          id: "p",
          createdAt: new Date(Date.parse(instant) + offset).toISOString(),
          author: { type: "person", id: "p" },
          body: "ok",
          local,
        };
        for (const rows of [
          [greeting, response],
          [response, greeting],
        ]) {
          const welcomed = welcomeOpen(rows as Message[], owner);
          expect(welcomed).toBe(local === "failed" || offset < 0 || (offset === 0 && rows[0] === response));
          expect(introCards({ welcomed, noAi: false, aiKnown: true, askStyle: true })).toEqual(
            welcomed ? [] : ["style"],
          );
        }
      }
  }
});

test("865b07a0ae — only an active member of this team releases the next question", () => {
  for (const n of [0, 1, 23, 24, 100]) {
    const team = Array.from({ length: n }, (_, i) => ({ id: String(i) }));
    for (const agentId of ["0", String(n - 1), "other"])
      for (const activeAt of [instant, null]) {
        const statuses = [
          { agentId: "other", activeAt: instant },
          { agentId, activeAt },
        ];
        for (const data of [undefined, statuses]) {
          const answered = teamAnswered(team, data);
          expect(answered).toBe(!n || (!!data && activeAt !== null && team.some((m) => m.id === agentId)));
          expect(introCards({ noAi: false, aiKnown: true, askStyle: true, answered })).toEqual(
            answered ? ["style"] : [],
          );
        }
      }
  }
});

test("every consumer shares the same team until its directory changes, preserving order and hidden entries", () => {
  forAll(array(pick(["right_hand", null])), (roles) => {
    const agents = roles.map((builtin, i) => ({ id: String(i), builtin, listed: i % 3 !== 0 }) as Agent);
    const team = teamWithoutRightHand(agents);
    expect(team).toEqual(agents.filter((a) => a.builtin !== "right_hand"));
    expect(teamWithoutRightHand(agents)).toBe(team);
    const added = { id: "new" } as Agent;
    const changed = [...agents, added];
    expect(teamWithoutRightHand(changed)).toEqual([...team, added]);
    expect(teamWithoutRightHand(agents)).toBe(team);
  });
});

test("an incomplete receipt keeps the plan readable without granting Undo on unknown agent ids", () => {
  const plan = { kind: "team_proposal", state: "created", params: { agents: [] }, expiresAt: instant };
  for (const agentIds of [undefined, null, 42, "id", [""], ["a", null], ["a", 12]]) {
    const read = teamProposalOf({ actionCard: { ...plan, created: { agentIds } } });
    expect(read?.params.agents).toBe(plan.params.agents);
    expect(read?.created).toBeUndefined();
  }
  for (const agentIds of [[], ["a", "b"]]) {
    const read = teamProposalOf({ actionCard: { ...plan, created: { agentIds } } });
    expect(read?.created?.agentIds).toEqual(agentIds);
    expect(read?.created?.skipped).toEqual([]);
  }
});
