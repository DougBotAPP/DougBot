import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type Agent, ApiProvider, keys, type Message, type Proposal, type TeamProposalCard } from "@dougbot/client";
import type { TeamWeekCard, TeamWeekRow } from "@dougbot/client/lib/team-week";
import { useAnswerChips, useTeamUndoable } from "@dougbot/client/lib/use-team-plan";
import { useTeamWeek } from "@dougbot/client/lib/use-team-week";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { TFunction } from "i18next";
import { createFakeApi, seedState } from "./fake-api";

afterEach(cleanup);

const t = ((key: string) => key) as TFunction;
const goRow: TeamWeekRow = {
  kind: "stuck",
  id: "s",
  channelId: "c",
  agentId: "a",
  dm: false,
  code: "computer",
  count: 1,
  held: true,
};
const skipRow: TeamWeekRow = { kind: "unanswered", id: "u", channelId: "c", count: 1 };

function mount(rows: TeamWeekRow[], failAt = -1) {
  const api = createFakeApi(
    seedState({
      proposals: [
        {
          id: "p",
          agentId: "a",
          target: { type: "agent_settings", agentId: "a" },
          status: "pending",
          stale: false,
        } as Proposal,
      ],
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls: string[] = [];
  const errors: unknown[] = [];
  const save = (value: string) => {
    calls.push(value);
    if (calls.length === failAt) throw new Error(value);
  };
  api.orgs.actOnTeamWeek = async (_org, _message, act) => {
    save("dismiss" in act ? "dismiss" : act.skip ? "skip" : act.rowId);
  };
  const accept = api.proposals.accept;
  api.proposals.accept = async (org, id, text) => {
    save(id);
    return accept(org, id, text);
  };
  const card = { rows, stats: { waiting: 0 }, done: {}, proposalIds: ["p"] } as unknown as TeamWeekCard;
  const hook = renderHook(
    () =>
      useTeamWeek({
        orgId: "o",
        dir: { agents: [], anyAgent: () => undefined },
        message: { id: "m" } as Message,
        card,
        t,
        locale: "en",
        decisions: null,
        go: (place) => save(place.to),
        failed: (e) => errors.push(e),
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>{children}</ApiProvider>
        </QueryClientProvider>
      ),
    },
  );
  return {
    current: () => hook.result.current,
    calls,
    errors,
    dispose: () => {
      hook.unmount();
      qc.clear();
    },
  };
}

test("422fd0520d — overlapping row, bulk, skip and dismiss presses run once and release after either outcome", async () => {
  for (const failAt of [-1, 1])
    for (const first of ["bulk", "skip", "row", "dismiss"] as const) {
      const { current, calls, errors, dispose } = mount([skipRow, { ...skipRow, id: "v" }], failAt);
      const { applyAll, dismiss, rows } = current();
      const [row] = rows;
      if (!row?.onSkip) throw new Error("Missing skip action");
      const start = { bulk: applyAll, skip: row.onSkip, row: row.onApply, dismiss };
      await act(async () => {
        await Promise.all([start[first](), ...Object.values(start).map((f) => f())]);
      });
      expect(calls).toEqual(
        first === "bulk" && failAt === -1 ? ["u", "v"] : [first === "bulk" || first === "row" ? "u" : first],
      );
      expect(errors.length).toBe(failAt === 1 ? 1 : 0);
      expect(current().busy).toBe(false);
      await act(async () => {
        await current().dismiss();
      });
      expect(calls.at(-1)).toBe("dismiss");
      dispose();
    }
});

test("the batch stops at the first rejection, never opens a screen or retires an agent, and keeps proposal order", async () => {
  for (const failAt of [1, 2, 3, 4]) {
    const { calls, errors, current, dispose } = mount(
      [
        goRow,
        skipRow,
        { kind: "model", id: "model", proposalId: "p", agentId: "a", from: "a", to: "b" },
        { kind: "retire", id: "archive", agentId: "a", proposalId: "archive" },
        { ...skipRow, id: "v" },
        { kind: "approvals", id: "a", approvalIds: ["a"], agentId: "a", since: "" },
      ],
      failAt,
    );
    expect(current().bulk.map((r) => r.row.id)).toEqual(["u", "model", "v"]);
    await act(async () => {
      await current().applyAll();
    });
    expect(calls).toEqual(["u", "p", "v"].slice(0, failAt));
    expect(errors.length).toBe(failAt > 3 ? 0 : 1);
    expect(current().busy).toBe(false);
    dispose();
  }
});

test("60e065f896 — two presses in one turn route a waiting, stuck or approval row once", async () => {
  for (const row of [
    goRow,
    { ...goRow, dm: true },
    { ...goRow, issueNumber: 4 },
    { kind: "waiting", id: "w", ids: ["w"], count: 1, since: "", agentId: null },
    { kind: "approvals", id: "a", approvalIds: ["a"], since: "", agentId: "a" },
  ] as TeamWeekRow[]) {
    const { calls, current, dispose } = mount([row]);
    const [fix] = current().rows;
    if (!fix) throw new Error("Missing row");
    await act(async () => {
      await Promise.all([fix.onApply(), fix.onApply()]);
    });
    expect(calls).toEqual([
      row.kind === "stuck"
        ? row.issueNumber
          ? "task"
          : row.dm
            ? "dm"
            : "channel"
        : row.kind === "waiting"
          ? "waiting"
          : "approval",
    ]);
    dispose();
  }
});

test("the ordered visible choices alone are sent and a saved answer freezes every control", () => {
  for (const multiple of [false, true])
    for (const choices of [["a", "b", "c"], ["c", "a"], ["b"]]) {
      const sent: string[] = [];
      const props = {
        multiple,
        choices: ["a", "b", "c"],
        answer: null as string | null,
        onSend: (text: string) => sent.push(text),
      };
      const { result, rerender, unmount } = renderHook(useAnswerChips, { initialProps: props });
      act(() => {
        for (const choice of ["c", "b", "a", "b"]) result.current.tap(choice);
      });
      rerender({ ...props, choices });
      act(() => result.current.send());
      const kept = choices.filter((x) => x !== "b");
      const expected = multiple ? (kept.length ? [kept.join(" · ")] : []) : ["c", "b", "a", "b"];
      expect(sent).toEqual(expected);
      rerender({ ...props, choices, answer: "b" });
      expect(result.current.listed).toEqual(choices.filter((x) => x === "b"));
      act(() => {
        result.current.tap("b");
        result.current.send();
      });
      expect(sent).toEqual(expected);
      unmount();
    }
});

test("aaf191494c — undo for a different creator needs every current and archived agent, even after a refresh", () => {
  const qc = new QueryClient();
  const api = createFakeApi(seedState());
  const base = {
    state: "created",
    created: { agentIds: ["a", "b"] },
    decidedByUserId: "owner",
    decidedAt: new Date().toISOString(),
  } as TeamProposalCard;
  const initialProps = { owner: false, manager: true, here: true, card: base };
  const { result, rerender, unmount } = renderHook(
    ({ owner, manager, here, card }) =>
      useTeamUndoable("o", { permissions: manager ? ["manage_agents"] : [] }, owner ? "owner" : "other", card, [
        { id: "a", canManage: here },
      ] as Agent[]),
    {
      initialProps,
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>{children}</ApiProvider>
        </QueryClientProvider>
      ),
    },
  );
  for (const owner of [false, true])
    for (const manager of [false, true])
      for (const here of [false, true])
        for (const gone of ["unknown", "archived", "deleted", "managed"]) {
          act(() => {
            qc.setQueryData(
              keys.formerAgents("o"),
              gone === "unknown" ? [] : [{ id: "b", deleted: gone === "deleted", canManage: gone === "managed" }],
            );
          });
          rerender({ owner, manager, here, card: base });
          expect(result.current).toBe(owner || (manager && here && (gone === "deleted" || gone === "managed")));
          rerender({ owner, manager, here, card: { ...base, created: undefined } });
          expect(result.current).toBe(false);
        }
  unmount();
  qc.clear();
});
