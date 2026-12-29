import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  mySidebarOrderState,
  mySidebarToolOrder,
  mySidebarView,
  PERSONAL_SIDEBAR_ITEMS,
  PERSONAL_SIDEBAR_SECTIONS,
  patchSidebarLayout,
  SIDEBAR_ITEMS,
  SIDEBAR_SECTIONS,
  setMySidebarOrder,
  setMySidebarToolOrder,
  setMySidebarView,
  sidebarViewOf,
} from "../src/sidebar-items";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);

// ae234601f3. A client on an older release can only send the tools it knew.
test("a stale tool order is completed in the workspace's mode and stays stable after reload", async () => {
  const f = await setup();
  const args = [f.db, f.org.id, f.owner.id] as const;
  for (const mode of ["personal", "team"] as const) {
    await f.db
      .insert(schema.organizationSettings)
      .values({ orgId: f.org.id, mode })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { mode } });
    const base = mode === "personal" ? PERSONAL_SIDEBAR_ITEMS : SIDEBAR_ITEMS;
    for (let size = 0; size <= base.length; size++) {
      const order = [...base].reverse().slice(0, size);
      const want = [...order, ...base.filter((id) => !order.includes(id))];
      for (const input of [order, ["removed", ...order, ...order, "unknown"]]) {
        expect(await setMySidebarToolOrder(...args, input)).toEqual(want);
        expect(await mySidebarToolOrder(...args)).toEqual(want);
      }
    }
    expect(await setMySidebarToolOrder(...args, null)).toEqual([...base]);
  }
});

test("merged section names and non-string values never count as a saved permutation", async () => {
  const f = await setup();
  const args = [f.db, f.org.id, f.owner.id] as const;
  await f.db
    .insert(schema.organizationSettings)
    .values({ orgId: f.org.id, mode: "personal" })
    .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { mode: "personal" } });
  for (let i = 1; i < SIDEBAR_SECTIONS.length; i++) {
    const merged = [
      ...SIDEBAR_SECTIONS.slice(0, i - 1),
      SIDEBAR_SECTIONS.slice(i - 1, i + 1).join(),
      ...SIDEBAR_SECTIONS.slice(i + 1),
    ];
    for (const order of [merged, [...SIDEBAR_SECTIONS.map((s) => [s])]]) {
      await f.db
        .update(schema.organizationMembers)
        .set({ sidebarItems: { order } as unknown as Record<string, string> })
        .where(eq(schema.organizationMembers.orgId, f.org.id));
      expect(await mySidebarOrderState(...args)).toEqual({ order: [...PERSONAL_SIDEBAR_SECTIONS], saved: false });
    }
    await expect(setMySidebarOrder(...args, merged)).rejects.toThrow("every section once");
  }
});

test("a normalized folder name survives another read and never splits an emoji", () => {
  for (let i = 35; i <= 43; i++)
    for (const suffix of ["🍋", "   text", " x", "字"]) {
      const name = "a".repeat(i) + suffix;
      const once = sidebarViewOf({ folders: [{ id: "f", name, items: [] }] });
      expect(sidebarViewOf(once)).toEqual(once);
      const title = once.folders[0]?.name ?? "";
      expect(title.length).toBeLessThanOrEqual(40);
      expect(title).not.toMatch(/[\uD800-\uDFFF]/u);
    }
});

// 2d82d2bffe. Devices change only the fields they know about.
test("simultaneous writes by older clients retain independent settings and explicit resets", async () => {
  const f = await setup();
  const args = [f.db, f.org.id, f.owner.id] as const;
  const required = {
    agentSort: "recent" as const,
    showAllAgents: false,
    pins: { agents: ["a"], people: ["p"], channels: [] },
  };
  const patches = [
    { rail: ["waiting"] },
    { partOrder: ["group:g"] },
    { pinOrder: ["p:p", "a:a"] },
    { whatsapp: true },
    { hiddenAgents: ["hidden"] },
  ];
  for (let k = 0; k < patches.length; k++) {
    await setMySidebarView(...args, sidebarViewOf(required));
    const writes = [...patches.slice(k), ...patches.slice(0, k)].map((p) =>
      setMySidebarView(...args, { ...required, ...p }),
    );
    await Promise.all([...writes, patchSidebarLayout(...args, { chatWidth: 312 })]);
    const expected = { ...sidebarViewOf(required), ...Object.assign({}, ...patches), chatWidth: 312 };
    expect(await mySidebarView(...args)).toEqual(expected);
    const reset = { ...required, rail: null, chatWidth: null, whatsapp: false };
    expect(await setMySidebarView(...args, reset)).toEqual({ ...expected, ...reset });
  }
});
