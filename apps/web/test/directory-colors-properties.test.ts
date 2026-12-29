import { expect, test } from "bun:test";
import type { Agent } from "@dougbot/client";
import { labShape } from "@dougbot/client/lib/workspace-shape";
import { exhaust, forAll, pick, product, tuple } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import { buildDirectory } from "@/hooks/useDirectory";
import { seedLegacyState, seedState } from "./fake-api";

test("d0f6539a57 shared initials use whole letters, aliases and colors follow the current directory", () => {
  forAll(tuple(pick(["🌴 ", " 👋 ", ""]), pick(["a", "É", "𐐨"]), pick(["d", "𐐧"])), ([prefix, a, b]) => {
    const make = (color: string) =>
      buildDirectory(
        {
          agents: [
            { id: "1", name: `${prefix + a}da`, handle: "ada" },
            {
              id: "2",
              name: `${prefix + a + b}las`,
              handle: "atlas",
              previousHandles: ["atlas-old"],
              appearance: { shape: "torre", color },
            },
          ] as Agent[],
          members: undefined,
          former: undefined,
          roles: undefined,
          membersPending: false,
          agentsPending: false,
        },
        ((k: string) => k) as TFunction,
      );
    const first = make("#aabbcc");
    expect(first.agentInitials("1")).toBe(a.toUpperCase());
    expect(first.agentInitials("2")).toBe(a.toUpperCase() + b);
    const author = { id: "2", type: "agent" } as const;
    for (const [directory, color] of [
      [first, "#aabbcc"],
      [make("#ffeeaa"), "#ffeeaa"],
      [first, "#aabbcc"],
    ] as const) {
      expect(directory.mentionName("ATLAS-OLD")).toBe(directory.authorName(author));
      expect(directory.mentionTone("ATLAS")).toBe(color);
      expect(directory.mentionTone("atlas-old")).toBe(color);
      expect(directory.nameColorOf(author)?.[1]).toBe(color);
      expect(directory.nameColorOf(author)).toBe(directory.nameColorOf(author));
    }
  });
});

test("the normal test workspace always uses the Lab layout with or without saved choices", () => {
  const org = seedState().me?.organizations[0];
  expect(labShape(org)).toBe(true);
  expect(labShape(seedLegacyState().me?.organizations[0])).toBe(false);
  exhaust(product([undefined, true, false], [undefined, true, false]), ([advanced, simpleMode]) => {
    const chatPrefs = { advanced, simpleMode };
    expect(labShape({ ...org, chatPrefs })).toBe(true);
  });
});
