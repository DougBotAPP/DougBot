import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type Approval, type CustomServer, keys } from "@dougbot/client";
import { approvalGroupWaitsFor } from "@dougbot/client/lib/approval-words";
import { array, exhaust, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import { act, cleanup, fireEvent } from "@testing-library/react";
import type { TFunction } from "i18next";
import { approvalView, nextApproval } from "@/pages/ApprovalsPage";
import { approvalVia } from "@/pages/approvals-helpers";
import { CATALOG, createFakeApi, ORG_ID, seedLegacyState, seedState } from "./fake-api";
import { notification } from "./fakes/notifications";
import { renderApp, settle } from "./render";

afterEach(cleanup);

function approvals(size: number) {
  const state = seedState();
  const first = state.approvals[0];
  if (!first) throw Error("missing approval fixture");
  state.approvals = Array.from({ length: size }, (_, i) => ({
    ...first,
    id: `item-${i}`,
    createdAt: new Date(Date.now() - (size - i) * 60000).toISOString(),
    messageId: null,
  }));
  return state;
}

test("the number of catalog and server subscriptions stays constant as the approvals list grows", async () => {
  const counts = [];
  for (const size of [1, 24]) {
    const state = approvals(size);
    const { services } = await renderApp(`/org/${ORG_ID}/approvals`, { api: createFakeApi(state) });
    await settle(5);
    expect(document.querySelectorAll(".ap-list .ap-li")).toHaveLength(size);
    counts.push(
      [keys.catalog, keys.customServers(ORG_ID)].map(
        (queryKey) => services.queryClient.getQueryCache().find({ queryKey })?.getObserversCount() ?? 0,
      ),
    );
    cleanup();
  }
  expect(counts[1]).toEqual(counts[0]);
});

test("inbox rows without approvals do not subscribe to the approvals list or an empty detail", async () => {
  for (const path of ["notifications", "waiting"]) {
    const counts = [];
    for (const size of [1, 16]) {
      const waiting = path === "waiting";
      const notifications = Array.from({ length: size }, (_, i) =>
        notification({
          id: `row-${i}`,
          kind: waiting ? "secret_request" : "mention",
          waiting,
          source: { channelId: "c" },
          latest: { text: "Hello" },
        }),
      );
      const state = waiting ? seedLegacyState({ notifications }) : seedState({ notifications });
      const { services } = await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
      await settle(5);
      expect(document.querySelectorAll(".nt [data-n]")).toHaveLength(size);
      counts.push(
        [keys.approvals(ORG_ID), keys.approval(ORG_ID, "")].map(
          (queryKey) => services.queryClient.getQueryCache().find({ queryKey })?.getObserversCount() ?? 0,
        ),
      );
      cleanup();
    }
    expect(counts[1]).toEqual(counts[0]);
    expect(counts[1]?.[1]).toBe(0);
  }
});

exhaust(["pending", "all"], (filter) => {
  test(`after a decision, the next visible request I can answer is selected (${filter})`, async () => {
    const state = approvals(5);
    const other = state.approvals[2];
    if (!other) throw Error("missing request");
    other.canDecide = false;
    const { services, router } = await renderApp(`/org/${ORG_ID}/approvals?open=item-1&filter=${filter}`, {
      api: createFakeApi(state),
    });
    const selected = () => document.querySelector<HTMLElement>(".ap-li.is-selected")?.dataset.id;
    await settle(5);
    expect(selected()).toBe("item-1");
    await act(async () => {
      services.queryClient.setQueryData<Approval[]>(keys.approvals(ORG_ID), (prev) =>
        prev?.map((a) => (a.id === "item-1" ? { ...a, status: "approved", canDecide: false } : a)),
      );
    });
    await settle(6);
    expect(selected()).toBe("item-3");
    expect(router.state.location.search.open).toBe("item-3");
    expect(state.calls.filter((c) => c.method === "approvals.approve")).toHaveLength(0);
  });
});

test("only requests outside the list read a detail, even when expanded, until the list catches up", async () => {
  for (const size of [1, 8]) {
    const state = seedLegacyState();
    state.approvals = approvals(size).approvals;
    state.approvalsWindow = size - 1;
    state.notifications = state.approvals.map((a) =>
      notification({
        id: a.id,
        kind: "approval",
        waiting: true,
        actors: [{ type: "agent", id: a.agentId }],
        source: { approvalId: a.id, channelId: a.channelId },
        latest: { title: "loading" },
      }),
    );
    const api = createFakeApi(state);
    const get = api.approvals.get;
    const calls: string[] = [];
    api.approvals.get = (org, id) => {
      calls.push(id);
      return get(org, id);
    };
    const { services } = await renderApp(`/org/${ORG_ID}/waiting`, { api });
    await settle(7);
    const row = () => document.querySelectorAll('[data-n="item-0"]');
    expect(row()).toHaveLength(1);
    const toggle = row()[0]?.querySelector(".dc-row__main");
    if (!toggle) throw Error("missing decision");
    fireEvent.click(toggle);
    await settle(5);
    expect(row()[0]?.classList.contains("is-open")).toBe(true);
    const qc = services.queryClient;
    const observers = () =>
      qc
        .getQueryCache()
        .find({ queryKey: keys.approval(ORG_ID, "item-0") })
        ?.getObserversCount();
    expect(observers()).toBe(1);
    await act(async () => {
      qc.setQueryData(keys.approvals(ORG_ID), state.approvals);
    });
    await settle(5);
    expect(observers()).toBe(0);
    expect(row()).toHaveLength(1);
    expect(row()[0]?.classList.contains("is-open")).toBe(true);
    expect(calls).toEqual(["item-0"]);
    cleanup();
  }
});

const status = pick(["pending", "approved", "refused", "expired", "canceled"] as const);
const flag = pick([true, false]);
test("filters partition before search, preserve card order and visit the next eligible survivor cyclically", () => {
  const base = approvals(20).approvals;
  forAll(
    array(
      record({
        status,
        canDecide: flag,
        visible: flag,
        next: status,
        allowed: flag,
        messageId: pick([null, "A", "B"]),
        agentId: pick(["a", "b"]),
        time: int(1, 4),
      }),
    ),
    (rows) => {
      const all = rows.map((r, i) => {
        const a = base[i];
        if (!a) throw Error("missing fixture");
        return { ...a, ...r, createdAt: String(r.time), decidedAt: String(5 - r.time) };
      });
      for (const filter of ["pending", "approved", "refused", "expired", "all"] as const) {
        const accepts = (a: Approval) =>
          filter === "all" || a.status === filter || (filter === "expired" && a.status === "canceled");
        const view = approvalView(all, filter, (a) => {
          expect(accepts(a)).toBe(true);
          return !!all.find((x) => x.id === a.id)?.visible;
        });
        const sorted = all
          .filter((a) => a.status === "pending")
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
        const mine = sorted.filter((a) => a.canDecide);
        expect(view.waiting).toBe(mine.length);
        expect(view.waiters).toEqual(filter === "pending" ? [...new Set(mine.map((a) => a.agentId))] : []);
        expect(view.counts[filter]).toBe(all.filter(accepts).length);
        const cards: Approval[][] = [];
        for (const a of sorted.filter((a) => accepts(a) && a.visible)) {
          const card = a.messageId && cards.find((c) => c[0]?.messageId === a.messageId);
          if (card) card.push(a);
          else cards.push([a]);
        }
        const decided = all
          .filter((a) => accepts(a) && a.visible && a.status !== "pending")
          .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
        expect(view.shownCards).toEqual(cards);
        const order = [...cards.flat(), ...decided];
        expect([...view.byId.values()]).toEqual(order);
        const after = new Map(
          all
            .filter((a) => a.visible && a.agentId === "a")
            .map((a) => [a.id, { ...a, status: a.next, canDecide: a.allowed }]),
        );
        order.forEach((selected, i) => {
          const next = [...order.slice(i + 1), ...order.slice(0, i)]
            .map((a) => after.get(a.id))
            .find((a) => a?.canDecide && a.status === "pending");
          expect(nextApproval(view.order, selected, after)).toBe(next?.id);
        });
      }
    },
  );
});

test("c75efc2e0e shared cards name each waiting approver once in request order, falling back only once settled", () => {
  forAll(
    record({
      owner: pick(["Ana", undefined]),
      list: array(record({ status, label: pick(["Ana", "Leo", "Rui", null]) })),
    }),
    ({ owner, list }) => {
      const names: string[] = [];
      const pending = list.some((a) => a.status === "pending");
      for (const row of list) {
        if (pending && row.status !== "pending") continue;
        const name = row.label ?? owner;
        if (name && !names.includes(name)) names.push(name);
      }
      const items = list.map(({ status, label }) => ({
        status,
        approvers: label ? { label, requestedByUserId: null, requesterDecides: false } : null,
      }));
      expect(approvalGroupWaitsFor(items, owner)).toBe(names.join(", ") || undefined);
    },
  );
});

const t = ((key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key) as TFunction;
test("5d992be1aa server names and 57d91b7fee mailbox identity and brand survive duplicate presets and account changes", () => {
  const a = approvals(1).approvals[0];
  const def = CATALOG.connectors.find((c) => c.kind === "remote_mcp");
  if (!a || !def) throw Error("missing fixtures");
  const url = "https://test.example/path";
  const preset = { ...def, serverUrl: url };
  const duplicate = { ...preset, id: "second" };
  const ignored = { ...preset, kind: "catalog" as const, id: "local" };
  const long = [...Array.from({ length: 30 }, () => ignored), duplicate, preset];
  for (const catalog of [[preset, duplicate], [duplicate, preset], [], long]) {
    for (const size of [1, 23, 24, 80])
      for (const iconUrl of [null, "/icon.png"]) {
        const server: CustomServer = {
          id: "account",
          label: "Team",
          serverUrl: `${url.toUpperCase()}///`,
          iconUrl,
          authType: "oauth",
          createdAt: "",
          reviewedAt: null,
          get tools(): never {
            throw Error("labels must not read tools");
          },
        };
        const servers = [
          server,
          ...Array.from({ length: size - 1 }, () => ({
            id: "account",
            label: "Later",
            serverUrl: url,
            tools: [],
            authType: "oauth" as const,
            createdAt: "",
            reviewedAt: null,
          })),
        ];
        const input = { ...a, connector: "custom:account", connectorAccount: "team" };
        expect(approvalVia(t, input, catalog, servers)).toEqual({
          kind: "connector",
          name: "Team",
          account: "team",
          def: catalog.find((d) => d.kind === "remote_mcp") ?? null,
          image: iconUrl,
        });
        expect(approvalVia(t, input, catalog, []).name).toBe("approvals.panel.orgConnector");
        for (const connector of ["email", null, preset.id]) {
          const email = {
            verb: "send" as const,
            mailbox: "Team",
            provider: "Gmail",
            from: "",
            to: [],
            cc: [],
            bcc: [],
            subject: "",
            body: "",
            original: null,
          };
          const via = approvalVia(t, { ...a, email, connector }, catalog, servers);
          if (connector === preset.id) expect(via.def).toBe(catalog.find((d) => d.id === connector) ?? null);
          else expect(via).toEqual({ kind: "mail", name: "Team", account: "Gmail", def: null });
        }
      }
  }
});

exhaust([2, 4, 7], (size) => {
  test(`9b04257429 and 1dfa733000 a queued request of ${size} shows one outcome and says what blocks it once`, async () => {
    const state = approvals(size);
    state.approvals.forEach((a, i) => {
      a.messageId = "shared";
      a.runId = "run";
      if (i === size - 1) Object.assign(a, { status: "approved", canDecide: false, decidedAt: a.createdAt });
    });
    await renderApp(`/org/${ORG_ID}/approvals?open=item-${size - 1}`, { api: createFakeApi(state) });
    await settle(6);
    expect(document.querySelector(".ap-li.is-selected")?.getAttribute("data-id")).toBe(`item-${size - 1}`);
    expect(document.querySelectorAll(".ap-review .ap-review__card.ap-outcome--queued")).toHaveLength(1);
    const line = document.querySelector(".ap-bar__text")?.textContent;
    if (!line) throw Error("missing queue reason");
    expect(document.body.textContent?.split(line)).toHaveLength(2);
  });
});

test("owner-only plan actions never recall a loan, and missing accounts offer no action", async () => {
  const state = seedState({
    notifications: ["one", "two", undefined].map((accountId, i) =>
      notification({ id: `plan-${i}`, kind: "plan_serves", source: { accountId }, latest: { plan: "Claude" } }),
    ),
  });
  await renderApp(`/org/${ORG_ID}/notifications`, { api: createFakeApi(state) });
  await settle(5);
  const buttons = document.querySelectorAll(".nt-steprow button");
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    fireEvent.click(button);
    await settle(3);
  }
  const updates = state.calls.filter(
    (c) => c.method === "machines.setAccountServes" || c.method === "machines.takeBackPlan",
  );
  expect(updates.map((c) => c.method)).toEqual(["machines.setAccountServes", "machines.setAccountServes"]);
  expect(updates.map((c) => c.args).sort()).toEqual([
    [ORG_ID, "one", "owner"],
    [ORG_ID, "two", "owner"],
  ]);
});
