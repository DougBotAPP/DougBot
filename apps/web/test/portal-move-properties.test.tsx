import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { keys, useMovePortalCard, usePortalPlan, useSetPortalClientPolicy } from "@dougbot/client";
import { act, cleanup } from "@testing-library/react";
import { PlanBoard } from "@/components/portal/PlanBoard";
import { ADA_ID, createFakeApi, fakePortalOf, ORG_ID, seedLegacyState } from "./fake-api";
import { type FakePortal, portalCard } from "./fakes/portal";
import { renderPage, settle } from "./render";

afterEach(cleanup);

function board(n: number) {
  const api = createFakeApi(seedLegacyState({ authConfig: { approvalPortal: true } }));
  const fake = fakePortalOf.get(api) as FakePortal;
  fake.cards = Array.from({ length: n }, (_, i) =>
    portalCard({ client: "acme", id: `card-${i}`, title: `Card ${i}`, task: `task-${i}`, order: i }),
  );
  return { api, fake };
}

test("one task subscription per board follows every change of the active cards", async () => {
  for (const n of [1, 8, 32]) {
    const { api, fake } = board(n);
    const plan = await api.portal?.plan(ORG_ID, "acme");
    if (!plan) throw new Error("Missing test plan");
    const { services, unmount } = await renderPage(<PlanBoard plan={plan} changes onOpen={() => {}} />, {
      api,
      org: true,
    });
    const key = keys.portalTasks(ORG_ID);
    const qc = services.queryClient;
    expect(qc.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(1);
    for (const step of [1, 3, n + 1]) {
      const tasks = fake.cards.flatMap(({ id }, i) =>
        (i + 1) % step
          ? []
          : [{ cardId: id, number: i, id: `task-${i}`, work: { agentId: ADA_ID, state: "working", place: null } }],
      );
      await act(async () => {
        qc.setQueryData(key, tasks);
      });
      await settle();
      expect(
        [...document.querySelectorAll(".plan-card")].map((el) => !!el.querySelector(".portal-card__work")),
      ).toEqual(fake.cards.map((_, i) => (i + 1) % step === 0));
    }
    unmount();
    expect(qc.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(0);
  }
});

test("02aa6e30d6 and 093d553c80 send the new date, explicit undo and unchanged dates distinctly", async () => {
  const { api, fake } = board(12);
  const portal = api.portal;
  if (!portal) throw new Error("Missing test portal");
  let move!: ReturnType<typeof useMovePortalCard>;
  function Probe() {
    move = useMovePortalCard(ORG_ID, "acme");
    return null;
  }
  const { services } = await renderPage(<Probe />, { api });
  const key = keys.portalPlan(ORG_ID, "acme");
  const qc = services.queryClient;
  const before = await portal.plan(ORG_ID, "acme");
  const first = fake.cards[0];
  if (!first) throw new Error("Missing test card");
  const calls: unknown[] = [];
  let active = 0;
  let peak = 0;
  portal.updateCard = async (_, id, fields) => {
    calls.push([id, fields]);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (id === first.id) {
      const card = qc.getQueryData<typeof before>(key)?.unlisted.at(-1);
      expect(card?.id).toBe(id);
      expect(card?.date).toBe(fields.date === undefined ? first.date : fields.date);
      throw new Error("Refused");
    }
    return first;
  };
  for (const date of ["2026-12-30T14:00", null, undefined]) {
    for (const length of [0, 1, 4, 5, 11]) {
      qc.setQueryData(key, before);
      calls.length = peak = 0;
      const renumber = fake.cards.slice(1, length + 1).map((c, i) => ({ cardId: c.id, order: i + 1 }));
      const patch = { list: null, order: 20, ...(date === undefined ? {} : { date }) };
      await act(async () => {
        await expect(move.mutateAsync({ cardId: first.id, ...patch, renumber })).rejects.toThrow("Refused");
      });
      expect(peak).toBe(Math.max(1, Math.min(4, length)));
      expect(calls).toStrictEqual([...renumber.map((r) => [r.cardId, { order: r.order }]), [first.id, patch]]);
      expect(qc.getQueryData(key)).toEqual(before);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    }
  }
});

test("a refusal removes only its own preview, even when two replies arrive out of order", async () => {
  const { api, fake } = board(2);
  const portal = api.portal;
  if (!portal) throw new Error("Missing test portal");
  let move!: ReturnType<typeof useMovePortalCard>;
  function Probe() {
    usePortalPlan(ORG_ID, "acme");
    move = useMovePortalCard(ORG_ID, "acme");
    return null;
  }
  const { services } = await renderPage(<Probe />, { api });
  const key = keys.portalPlan(ORG_ID, "acme");
  const qc = services.queryClient;
  const before = await portal.plan(ORG_ID, "acme");
  const ids = fake.cards.map((c) => c.id);
  const saved = new Map<string, (ok: boolean) => void>();
  portal.updateCard = (_, id, fields) =>
    new Promise((resolve, reject) => {
      const card = fake.cards.find((c) => c.id === id);
      if (!card) throw new Error("Missing card");
      saved.set(id, (ok) => {
        if (!ok) return reject(new Error("Refused"));
        Object.assign(card, fields);
        resolve(card);
      });
    });
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    for (const success of [0, 1, 2, 3]) {
      saved.clear();
      fake.cards.forEach((card, i) => {
        card.order = i;
      });
      qc.setQueryData(key, before);
      const pending = fake.cards.map((c, i) =>
        move.mutateAsync({ cardId: c.id, list: null, order: i + 10 }).then(
          () => true,
          () => false,
        ),
      );
      await settle();
      const expected = [10, 11];
      for (const i of order) {
        const ok = Boolean(success & (1 << i));
        await act(async () => {
          const finish = saved.get(`card-${i}`);
          if (!finish) throw new Error("Missing send");
          finish(ok);
          expect(await pending[i]).toBe(ok);
        });
        if (!ok) expected[i] = i;
        const rows = qc.getQueryData<typeof before>(key)?.unlisted;
        expect(ids.map((id) => rows?.find((r) => r.id === id)?.order)).toEqual(expected);
      }
    }
  }
});

test("policy rollback respects a concurrent move and an equal but newer cache write", async () => {
  const { api } = board(2);
  const portal = api.portal;
  if (!portal) throw new Error("Missing test portal");
  let move!: ReturnType<typeof useMovePortalCard>;
  let policy!: ReturnType<typeof useSetPortalClientPolicy>;
  function Probe() {
    policy = useSetPortalClientPolicy(ORG_ID);
    move = useMovePortalCard(ORG_ID, "acme");
    return null;
  }
  const { services } = await renderPage(<Probe />, { api });
  const key = keys.portalPlan(ORG_ID, "acme");
  const qc = services.queryClient;
  const before = await portal.plan(ORG_ID, "acme");
  for (const newer of [false, true]) {
    qc.setQueryData(key, before);
    let refuse!: () => void;
    portal.setClientPortalPolicy = () =>
      new Promise((_, reject) => {
        refuse = () => reject(new Error("Refused"));
      });
    const write = policy.mutateAsync({ client: "acme", portalPolicy: "required" });
    await settle();
    expect(qc.getQueryData<typeof before>(key)?.portalPolicy).toBe("required");
    await act(async () => {
      await move.mutateAsync({ cardId: "card-0", list: null, order: 10 });
      if (newer) {
        const data = qc.getQueryData(key);
        expect(qc.setQueryData(key, structuredClone(data))).toBe(data);
      }
      refuse();
      await expect(write).rejects.toThrow("Refused");
    });
    const current = qc.getQueryData<typeof before>(key);
    expect(current?.portalPolicy).toBe(newer ? "required" : before.portalPolicy);
    expect(current?.unlisted.at(-1)?.order).toBe(10);
  }
});
