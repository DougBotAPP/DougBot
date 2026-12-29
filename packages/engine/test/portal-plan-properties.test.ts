import { expect, test } from "bun:test";
import { createFakeApprovalPortal } from "@dougbot/adapters";
import { portalPlan } from "../src/approval-portal-plan";

test("the schedule partitions each client's cards in stable order, including deleted lists and ties", async () => {
  for (const count of [0, 1, 2, 17, 100]) {
    const portal = createFakeApprovalPortal();
    const lists = await Promise.all(Array.from({ length: count }, (_, i) => portal.createList("a", String(i))));
    for (let i = 0; i < 250; i++) {
      const row = await portal.createCard(i % 11 ? "a" : "b", {
        title: String(i),
        list: lists[i % (count + 2)]?.id ?? (i % 2 ? null : "deleted"),
        order: i % 4,
        done: i % 7 === 0,
      });
      row.createdAt = i % 3;
    }
    const before = await portal.cards("a");
    const sorted = before.slice().sort((x, y) => x.order - y.order || x.createdAt - y.createdAt);
    const plan = await portalPlan(portal, "a");
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
    expect(ids(plan.lists)).toEqual(ids(lists));
    for (const list of plan.lists) {
      expect(ids(list.cards)).toEqual(ids(sorted.filter((card) => card.list === list.id)));
    }
    expect(ids(plan.unlisted)).toEqual(ids(sorted.filter((c) => !lists.some((l) => l.id === c.list))));
    expect(await portal.cards("a")).toEqual(before);
  }
});
