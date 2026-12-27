import { expect, test } from "bun:test";
import { chatPrefsOf, DEV_QUEUE_MAX_ITEMS, DEV_QUEUE_MAX_PROJECTS } from "../src";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("chatPrefsOf sanitizes devQueue keys, UUIDs, duplicates, and forbidden keys", () => {
  const id1 = uuid(1);
  const id2 = uuid(2);
  const parsed = chatPrefsOf({
    devQueue: {
      " Loja ": [id1.toUpperCase(), "not-a-uuid", id1, id2],
      "": [id1],
      constructor: [id1],
      empty: [],
      badValue: "oops",
    },
  });
  expect(parsed.devQueue).toEqual({
    loja: [id1, id2],
  });
});

test("chatPrefsOf caps devQueue projects and items per project", () => {
  const manyProjects: Record<string, string[]> = {};
  for (let i = 0; i < DEV_QUEUE_MAX_PROJECTS + 10; i++) {
    manyProjects[`proj-${i}`] = [uuid(i + 1)];
  }
  const parsedProjects = chatPrefsOf({ devQueue: manyProjects }).devQueue ?? {};
  expect(Object.keys(parsedProjects)).toHaveLength(DEV_QUEUE_MAX_PROJECTS);

  const manyItems = Array.from({ length: DEV_QUEUE_MAX_ITEMS + 15 }, (_, i) => uuid(i + 1));
  const parsedItems = chatPrefsOf({ devQueue: { loja: manyItems } }).devQueue?.loja ?? [];
  expect(parsedItems).toHaveLength(DEV_QUEUE_MAX_ITEMS);
});

test("chatPrefsOf preserves empty devQueue object so clearing persists", () => {
  expect(chatPrefsOf({ devQueue: {} }).devQueue).toEqual({});
  expect(chatPrefsOf({ devQueue: [] }).devQueue).toBeUndefined();
  expect(chatPrefsOf({ devQueue: "nope" }).devQueue).toBeUndefined();
});
