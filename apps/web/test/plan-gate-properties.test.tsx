import { afterEach, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type ApiClient, ApiProvider, keys, type MachineAccount, type Me, type OrgSummary } from "@dougbot/client";
import { ALL_AGENTS, PLAN_CHOICES, planOptions } from "@dougbot/client/lib/no-ai";
import { planWait, usePlanActions } from "@dougbot/client/lib/use-plan-gates";
import { array, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { createInstance } from "i18next";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { type PlanGates, PlanPanel, useGatesWithoutAgent, usePlanGates } from "../src/components/ai/ConnectAiSteps";
import { bestHave, ConnectHave, HaveList, HaveRow, sortHave } from "../src/components/arrival/ConnectHave";
import { OrgProvider } from "../src/components/org-context";
import { createFakeApi, fakeAgentBrain, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(cleanup);
const i18n = createInstance();
await i18n.init({ lng: "en", resources: {} });

function setup(hold?: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const computers = ["one", "two"].map((machineId) => ({
    machineId,
    name: machineId,
    online: true,
    mine: true,
    canAdd: true,
    keys: true,
    brains: { codex: true, claude_code: true },
  }));
  const accounts = { accounts: [], computers };
  const calls: string[] = [];
  const releases: (() => void)[] = [];
  const wait = () => new Promise<void>((done) => releases.push(done));
  const api = {
    agents: {
      async brain(_org: string, id: string) {
        calls.push(id);
        await wait();
        return fakeAgentBrain(id, { computer: null });
      },
    },
    sandbox: {},
    machines: {
      async aiAccounts() {
        calls.push("accounts");
        await wait();
        return accounts;
      },
      async refreshAccountUsage() {
        calls.push("usage");
      },
    },
  } as unknown as ApiClient;
  const org = { id: "org", standing: hold ? { state: "hold", reason: hold } : undefined } as OrgSummary;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <ApiProvider client={api}>
        <I18nextProvider i18n={i18n}>
          <OrgProvider org={org} me={{} as Me}>
            {children}
          </OrgProvider>
        </I18nextProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
  qc.setQueryData(keys.computerSetup("org"), { mode: "external", state: "ready", machineId: "one" });
  qc.setQueryData(keys.machines("org"), []);
  qc.setQueryData(keys.aiAccounts("org"), accounts);
  for (const id of ["a", "b"])
    qc.setQueryData(
      keys.agentBrain("org", id),
      fakeAgentBrain(id, { computer: id === "a" ? null : { machineId: "two", online: false, name: "two" } }),
    );
  const release = (count = releases.length) =>
    act(async () => {
      for (const done of releases.splice(0, count)) done();
    });
  return { wrapper, qc, calls, release, computers, api };
}

test("fb3008af31, a46d1c7d37: while both reads settle only the agent waiting for a computer is catching up", async () => {
  const { wrapper, qc, calls, release } = setup();
  const h = renderHook((id: string) => usePlanGates("org", id), { wrapper, initialProps: "a" });
  try {
    expect(h.result.current.catching).toBe(true);
    expect(calls).toEqual(["usage", "a", "accounts"]);
    h.rerender("b");
    expect(h.result.current.catching).toBe(false);
    for (const plan of PLAN_CHOICES) expect(h.result.current.gateOf(plan).state).toBe("offline");
    await release();
    expect(h.result.current.gateOf("claude").state).toBe("offline");
  } finally {
    h.unmount();
    await release();
    qc.clear();
  }
});

test("a46d1c7d37: a refreshed agent still without a computer stops waiting once per scope", async () => {
  const { wrapper, qc, calls, release } = setup();
  const h = renderHook(() => usePlanGates("org", "a"), { wrapper });
  try {
    for (const plan of PLAN_CHOICES) expect(h.result.current.gateOf(plan).state).toBe("ready");
    await release();
    await waitFor(() => expect(h.result.current.catching).toBe(false));
    for (const plan of PLAN_CHOICES) {
      h.rerender();
      expect(h.result.current.gateOf(plan).state).toBe("missing");
    }
    expect(calls).toEqual(["usage", "a", "accounts"]);
  } finally {
    h.unmount();
    qc.clear();
  }
});

test("6e9ff325f8: a plan never appears ready on billing hold even while the agent is behind setup", async () => {
  for (const hold of ["payment", "unpaid", "ended"] as const) {
    const { wrapper, qc, release } = setup(hold);
    const h = renderHook(() => usePlanGates("org", "a"), { wrapper });
    try {
      for (const plan of PLAN_CHOICES) expect(h.result.current.gateOf(plan)).toEqual({ state: "billing", hold });
    } finally {
      h.unmount();
      await release();
      qc.clear();
    }
  }
});

test("an explicit destination follows the requested computer, including when it disappears", () => {
  const { wrapper, qc, computers } = setup();
  const h = renderHook((machineId: string) => useGatesWithoutAgent("org", true, { machineId }), {
    wrapper,
    initialProps: "one",
  });
  try {
    for (const id of ["one", "two", "gone", "one"]) {
      h.rerender(id);
      const expected = computers.find((c) => c.machineId === id);
      expect(h.result.current.selected).toEqual(expected);
      expect(h.result.current.missing).toBe(!expected);
      expect(h.result.current.canChoose).toBe(false);
      for (const plan of PLAN_CHOICES) expect(h.result.current.at(plan).computer).toEqual(expected);
    }
  } finally {
    h.unmount();
    qc.clear();
  }
});

test("fb3008af31: the accounts and agent reads both have to finish, including when a new agent is selected mid-read", async () => {
  const { wrapper, qc, release } = setup();
  qc.setQueryData(keys.agentBrain("org", "b"), fakeAgentBrain("b", { computer: null }));
  const h = renderHook((id: string) => usePlanGates("org", id), { wrapper, initialProps: "a" });
  try {
    h.rerender("b");
    for (let i = 0; i < 3; i++) {
      await release(1);
      expect(h.result.current.catching).toBe(true);
    }
    await release();
    await waitFor(() => expect(h.result.current.catching).toBe(false));
    expect(h.result.current.gateOf("chatgpt").state).toBe("missing");
  } finally {
    h.unmount();
    await release();
    qc.clear();
  }
});

test("ae8ac112d9: both Claude and ChatGPT wait for the computer's own sign-in, and live pauses override cached ones", async () => {
  const { wrapper, qc, release } = setup();
  qc.removeQueries({ queryKey: keys.aiAccounts("org") });
  qc.setQueryData(
    keys.agentBrain("org", "b"),
    fakeAgentBrain("b", { computer: { machineId: "two", name: "two", online: true, paused: true } }),
  );
  const h = renderHook(() => usePlanGates("org", "b"), { wrapper });
  try {
    for (const choice of ["claude", "chatgpt", "zai"] as const)
      expect(h.result.current.gateOf(choice).state).toBe("loading");
    await release();
    await waitFor(() => expect(h.result.current.row?.machineId).toBe("two"));
    for (const paused of [undefined, null, { until: null }, null]) {
      act(() => {
        qc.setQueryData(keys.machines("org"), [{ id: "two", paused }]);
      });
      h.rerender();
      for (const choice of ["claude", "chatgpt", "zai"] as const)
        expect(h.result.current.gateOf(choice).state).toBe(paused === null ? "ready" : "paused");
    }
  } finally {
    h.unmount();
    await release();
    qc.clear();
  }
});

test("259ce79e46: the current permission decides whether to wait for the computer, including an explicit refusal", async () => {
  for (const canUsePlans of [false, true])
    for (const canConnectPlans of [false, true, undefined]) {
      const { wrapper, qc, release } = setup();
      qc.setQueryData(
        keys.agentBrain("org", "a"),
        fakeAgentBrain("a", { computer: null, canConnectPlans, canUsePlans }),
      );
      const h = renderHook(() => usePlanGates("org", "a"), { wrapper });
      try {
        const allowed = canConnectPlans ?? canUsePlans;
        expect(h.result.current.catching).toBe(allowed);
        for (const choice of PLAN_CHOICES)
          expect(h.result.current.gateOf(choice).state).toBe(allowed ? "ready" : "locked");
      } finally {
        h.unmount();
        await release();
        qc.clear();
      }
    }
});

const shared: MachineAccount = {
  id: "shared",
  kind: "claude_code",
  label: "Team plan",
  email: null,
  plan: null,
  status: "active",
  ownerId: "me",
  ownerName: "Me",
  mine: true,
  shared: true,
  usedBy: [],
  usage: null,
  provider: null,
  keyHint: null,
};
const ready: PlanGates = {
  machines: undefined,
  gateOf: () => ({ state: "ready" }),
  view: fakeAgentBrain("a", { ownSignIn: false }),
  row: undefined,
  failed: false,
  retry: () => {},
  edition: "selfhost",
  waited: false,
  markWaited: () => {},
  catching: false,
};

test("4cb2c5263f: team assignment keeps every failure until its own retry, never repeats a success and finishes once", async () => {
  const agents = ["Ada", "Atlas", "Lia"].map((name) => ({ id: name, name }));
  for (const mask of [1, 2, 3, 4, 5, 6, 7, 0]) {
    const api = createFakeApi(seedState());
    const attempts: string[] = [];
    const successes: string[] = [];
    const results: string[][] = [];
    const failed = agents.filter((_, i) => mask & (1 << i)).map((a) => a.id);
    api.agents.setBrain = async (_org, id, input) => {
      expect(input.account).toBe(shared.id);
      attempts.push(id);
      if (failed.includes(id) && attempts.indexOf(id) === attempts.length - 1) throw Error("simulated failure");
      return fakeAgentBrain(id);
    };
    await renderPage(
      <PlanPanel
        choice="claude"
        gates={ready}
        agents={agents}
        all={agents}
        target={ALL_AGENTS}
        use={shared}
        onTarget={() => {}}
        onKey={() => {}}
        onDone={(ids) => results.push(ids)}
        onAssigned={(id) => successes.push(id)}
      />,
      { api, org: true },
    );
    await settle(5);
    const ids = agents.map((a) => a.id);
    expect(attempts).toEqual(ids);
    for (const id of failed) {
      expect(results).toEqual([]);
      expect(document.body.textContent).toContain(`${id} não conseguiu`);
      await act(async () => fireEvent.click(screen().getByRole("button", { name: "Tentar de novo" })));
      await settle(5);
    }
    expect(attempts).toEqual([...ids, ...failed]);
    expect(successes.toSorted()).toEqual(ids.toSorted());
    expect(results).toEqual([ids]);
    cleanup();
  }
});

test("b67b345afc: a selected row wins over a signed-out agent account, including an explicit row without an email", () => {
  for (const choice of ["claude", "gemini"] as const)
    for (const everyone of [false, true])
      for (const isReady of [false, true]) {
        const kind = choice === "gemini" ? "antigravity" : "claude_code";
        const old: MachineAccount = {
          ...shared,
          kind,
          id: "old",
          status: "signed_out",
          email: "old@example.test",
          provider: choice === "gemini" ? "enterprise" : null,
        };
        const view = fakeAgentBrain("a", { account: "old", accounts: [old, { ...shared, kind }] });
        for (const hint of [
          undefined,
          {},
          { again: "new" },
          { email: "row@example.test" },
          { again: "new", email: null },
        ] as const) {
          const result = planOptions(choice, view, undefined, isReady, hint, everyone);
          if (hint) {
            expect(result.login).toEqual({
              again: "again" in hint ? hint.again : undefined,
              email: "email" in hint ? hint.email : undefined,
            });
            expect(result.ownable).toBe(false);
          } else {
            expect(result.login.again).toBe(everyone ? undefined : "old");
            expect(result.login.email).toBe(everyone ? undefined : old.email);
            expect(result.login.provider).toBe(!everyone && choice === "gemini" ? "enterprise" : undefined);
          }
          expect(result.existing.map((a) => a.id)).toEqual(isReady && !hint ? ["shared"] : []);
        }
      }
});

test("410d0c9e1e, 1e0fbd4e00: interrupted sign-ins remain mounted, including before the first agent exists", () => {
  for (const choice of PLAN_CHOICES)
    for (const state of ["offline", "ready", "preparing", "paused", "missing", "loading"] as const)
      for (const active of [false, true])
        for (const target of [undefined, { machineId: "a", name: "A" }]) {
          const info = planWait(
            i18n.t,
            null,
            choice,
            { edition: "selfhost" },
            state === "preparing" ? { state, view: null } : { state },
            target,
            active,
          );
          expect(info.steps).toBe(state === "ready" || state === "preparing" || (active && state === "offline"));
          expect(info.computer).toBe(target?.name ?? "");
          expect(info.signingIn).toBe(active);
        }
});

const reading = (usedPercent: number) => ({
  source: "turn" as const,
  at: "2026-01-01T00:00:00Z",
  windows: [{ kind: "seven_day" as const, usedPercent }],
});
test("the initial plan is the first usable row of the stable full ordering, with one eligibility check per unlocked row", () => {
  forAll(
    array(
      tuple(
        pick(["use", "locked", "move", "again", "also"] as const),
        pick([0, 5, 50, 80, 99, 100, null]),
        pick([true, false]),
      ),
      { max: 100 },
    ),
    (entries) => {
      const rows = entries.map(([act, used, off], i) => ({
        kind: "account" as const,
        act,
        choice: {
          login: {
            ...shared,
            id: String(i),
            kind: off ? ("codex" as const) : ("claude_code" as const),
            usage: used === null ? null : reading(used),
          },
          also: false,
          usedBy: [],
        },
      }));
      const reference = entries
        .map(([act, used, off], i) => ({
          i,
          off: off || act === "locked",
          score: (used === 100 ? 4000 : 0) + (act === "move" || act === "use" ? 0 : 1000) + (used ?? 50),
        }))
        .sort((a, b) => Number(a.off) - Number(b.off) || a.score - b.score);
      const first = reference.find((r) => !r.off);
      let calls = 0;
      expect(
        bestHave(rows, (c) => {
          calls++;
          return c === "chatgpt";
        }),
      ).toBe(first ? `account:${first.i}` : undefined);
      expect(calls).toBe(entries.filter(([act]) => act !== "locked").length);
      const ranked = rows.map(({ act, choice: { login } }, i) => ({
        i,
        usage: login.usage,
        signIn: act !== "use" && act !== "move",
        off: act === "locked" || login.kind === "codex",
      }));
      expect(sortHave(ranked).map((x) => x.i)).toEqual(reference.map((x) => x.i));
    },
  );
});

test("3ecf41c8b9: plan percentages remain accessible while the decorative bar stays hidden", async () => {
  const api = createFakeApi(seedState());
  const readings = [0, 37, 85, 100];
  await renderPage(
    <section>
      {readings.map((n) => (
        <HaveRow
          key={n}
          still
          checked
          item={{
            id: String(n),
            title: "Test",
            whose: "Me",
            mark: null,
            group: { key: "mine", label: "Mine" },
            usage: reading(n),
          }}
        />
      ))}
    </section>,
    { api, org: true },
  );
  const rooms = [...document.querySelectorAll(".arrival-have__room")];
  expect(rooms.length).toBe(readings.length);
  for (const [i, room] of rooms.entries()) {
    expect(room.closest('[aria-hidden="true"]')).toBeNull();
    expect(room.querySelector(".arrival-have__meter")?.getAttribute("aria-hidden")).toBe("true");
    expect(room.querySelector(".arrival-have__pct")?.textContent).toBe(`${String(readings[i])}%`);
  }
});

test("partial writes refresh exactly the changed brains and their workspace, including the phone's immediate reply", async () => {
  const ids = ["a", "b", "constructor", "c"];
  for (const action of ["move", "own", "team"] as const)
    for (let stop = 0; stop <= ids.length; ++stop) {
      const { api, qc, wrapper } = setup();
      const calls: string[] = [];
      const write = (org: string, id: string) => {
        calls.push(`${org}/${id}`);
        if (id === ids[stop]) throw Error("offline");
      };
      api.agents.setBrain = async (org, id, input) => {
        write(org, id);
        return fakeAgentBrain(id, { account: input.account });
      };
      api.sandbox.setTarget = async (org, id, machineId) => {
        write(org, id);
        return { kind: "machine", machineId: machineId ?? "", online: true, name: "Target" };
      };
      const globals = [keys.agents, keys.aiAccounts, keys.aiStatus, keys.machines].map((key) => key("org"));
      const untouched = [
        keys.agents("elsewhere"),
        keys.agentBrain("elsewhere", "a"),
        keys.agentBrain("org", "other"),
        ["org", "org", "agent", "a", "notes"],
      ];
      for (const key of [
        ...globals,
        ...untouched,
        keys.computers("org"),
        ...ids.map((id) => keys.agentBrain("org", id)),
      ])
        qc.setQueryData(key, "unchanged");
      const h = renderHook(() => usePlanActions("org", "claude_code", true), { wrapper });
      const changed = action === "team" ? ids.filter((id) => id !== ids[stop]) : ids.slice(0, stop);
      try {
        await act(async () => {
          if (action === "team") expect(await h.result.current.assign(ids, shared)).toEqual(changed);
          else {
            const pending = action === "move" ? h.result.current.move(ids, "target") : h.result.current.saveOwn(ids);
            if (stop < ids.length) await expect(pending).rejects.toThrow("offline");
            else await pending;
          }
        });
        expect(calls).toEqual((action === "team" ? ids : ids.slice(0, stop + 1)).map((id) => `org/${id}`));
        expect(h.result.current.movingComputer).toBe(false);
        expect(h.result.current.saving).toBe(0);
        expect(h.result.current.failed?.agentId).toBe(action === "team" ? ids[stop] : undefined);
        for (const id of ids) {
          const key = keys.agentBrain("org", id);
          expect(qc.getQueryState(key)?.isInvalidated).toBe(changed.includes(id));
          if (action !== "move" && changed.includes(id))
            expect(qc.getQueryData(key)).toMatchObject({ account: action === "team" ? shared.id : null });
          else expect(qc.getQueryData(key)).toBe("unchanged");
        }
        for (const key of untouched) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
        for (const key of globals) expect(qc.getQueryState(key)?.isInvalidated).toBe(changed.length > 0);
        expect(qc.getQueryState(keys.computers("org"))?.isInvalidated).toBe(action === "move");
      } finally {
        h.unmount();
        qc.clear();
      }
    }
});

test("overlapping team submissions reserve even the queued agents and invalidate the shared queries once", async () => {
  for (const size of [1, 2, 17, 101]) {
    const { api, qc, wrapper } = setup();
    const ids = Array.from({ length: size }, (_, i) => String(i));
    const calls: string[] = [];
    const first = Promise.withResolvers<void>();
    const invalidations = spyOn(qc, "invalidateQueries");
    api.agents.setBrain = async (_org, id) => {
      calls.push(id);
      await first.promise;
      return fakeAgentBrain(id);
    };
    const h = renderHook(() => usePlanActions("org", "claude_code"), { wrapper });
    try {
      await act(async () => {
        const batch = h.result.current.assign([...ids, "0"], shared);
        const duplicate = h.result.current.assign(ids.toReversed(), shared);
        expect(calls).toEqual(["0"]);
        first.resolve();
        expect(await duplicate).toEqual([]);
        expect(await batch).toEqual(ids);
      });
      expect(calls).toEqual(ids);
      expect(invalidations).toHaveBeenCalledTimes(5);
      expect(h.result.current.saving).toBe(0);
    } finally {
      first.resolve();
      invalidations.mockRestore();
      h.unmount();
      qc.clear();
    }
  }
});

test("a workspace key outranks a full plan, but a reset window restores the plan's priority", () => {
  const key = {
    kind: "key" as const,
    key: { id: "same", label: "Team", provider: "openai", keyHint: "test", createdAt: "", revokedAt: null },
  };
  for (const resetsAt of ["2000-01-01T00:00:00Z", "2999-01-01T00:00:00Z", undefined])
    for (const act of ["use", "again", "locked"] as const)
      for (const usedPercent of [80, 99, 100]) {
        const usage = { ...reading(usedPercent), windows: [{ kind: "seven_day" as const, usedPercent, resetsAt }] };
        const plan = {
          kind: "account" as const,
          act,
          choice: { login: { ...shared, id: "same", usage }, also: false, usedBy: [] },
        };
        for (const rows of [
          [key, plan],
          [plan, key],
        ]) {
          const eligible = act !== "locked" && (usedPercent < 100 || resetsAt?.startsWith("2000"));
          expect(bestHave(rows, () => false)).toBe(eligible ? "account:same" : "key:same");
          expect(bestHave(rows, () => true)).toBe("key:same");
        }
      }
});

test("ranking keeps the selected overflow row, groups by owner, and searches across owners and limits", async () => {
  for (const count of [4, 5, 11]) {
    const items = Array.from({ length: count }, (_, i) => ({
      id: String(i),
      title: `Plan ${i}`,
      whose: i % 2 ? "Other" : "Mine",
      mark: null,
      group: i % 2 ? { key: "other", label: "Other" } : { key: "mine", label: "Mine" },
      usage: reading(i === count - 1 ? 100 : i),
    }));
    const props = { items: items.toReversed(), value: String(count - 1), onChange: () => {}, label: "Options" };
    const titles = () => [...document.querySelectorAll(".arrival-have__title")].map((x) => x.textContent);
    const api = createFakeApi(seedState());
    await renderPage(<HaveList {...props} />, { api, org: true });
    expect(titles()).toEqual(["Plan 0", "Plan 1", "Plan 2", `Plan ${count - 1}`]);
    expect(document.querySelector('.arrival-have__row[data-state="checked"] .arrival-have__title')?.textContent).toBe(
      `Plan ${count - 1}`,
    );
    cleanup();
    await renderPage(<HaveList {...props} all />, { api, org: true });
    const names = items.map((x) => x.title);
    const open = names.slice(0, -1);
    expect(titles()).toEqual([...open.filter((_, i) => !(i % 2)), ...open.filter((_, i) => i % 2), ...names.slice(-1)]);
    const search = screen().getByRole("searchbox");
    for (const value of ["  oThEr ", "PlAn", "absent"]) {
      await act(async () => fireEvent.change(search, { target: { value } }));
      expect(titles()).toEqual(value === "absent" ? [] : value === "PlAn" ? names : names.filter((_, i) => i % 2));
    }
    cleanup();
  }
});

test("the collapsed account picker only formats visible rows, including a selection outside the top three", async () => {
  for (const size of [3, 4, 50])
    for (const selected of [0, size - 1]) {
      const formatted = new Set<number>();
      const rows = Array.from({ length: size }, (_, i) => ({
        act: "use" as const,
        kind: "account" as const,
        choice: {
          login: {
            ...shared,
            id: String(i),
            label: `User ${i}`,
            usage: reading(i),
            get usedBy() {
              formatted.add(i);
              return [];
            },
          },
          also: false,
          usedBy: [],
        },
      })).reverse();
      await renderPage(
        <ConnectHave
          rows={rows}
          value={`account:${selected}`}
          agentName="Ada"
          onChange={() => {}}
          dims={() => false}
        />,
        { api: createFakeApi(seedState()), org: true },
      );
      const visible = [...new Set([0, 1, 2, selected])];
      expect([...document.querySelectorAll(".arrival-have__title")].map((x) => x.textContent)).toEqual(
        visible.map((i) => `User ${i}`),
      );
      expect([...formatted].sort((a, b) => a - b)).toEqual(visible);
      cleanup();
    }
});
