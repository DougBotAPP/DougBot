import { describe, expect, test } from "bun:test";
import { detectSource, parsePackage } from "../src/lib/import";

describe("OpenClaw workspaceDirs, seed handling, and channel member dedup", () => {
  test("detects root memory/, nested workspace/memory/, and nested memory/memory/ without O(D*F) scans", () => {
    expect(
      detectSource([
        { name: "SOUL.md", text: "Helpful assistant." },
        { name: "memory/2026-10-01.md", text: "Note" },
      ]),
    ).toBe("openclaw");

    expect(
      detectSource([
        { name: "agent-a/SOUL.md", text: "Alpha" },
        { name: "agent-a/memory/log.md", text: "Log" },
        ...Array.from({ length: 80 }, (_, i) => ({ name: `other-${i}/readme.txt`, text: "noise" })),
      ]),
    ).toBe("openclaw");

    // Folder literally named "memory" that is itself a workspace with a nested memory/ folder.
    const nestedMemory = parsePackage([
      { name: "memory/SOUL.md", text: "Memory agent." },
      { name: "memory/memory/day1.md", text: "Remember this." },
    ]);
    expect(nestedMemory.bundle.agents.map((a) => a.key)).toEqual(["memory"]);
    expect(nestedMemory.bundle.notes.map((n) => n.content)).toEqual(["Remember this."]);
  });

  test("custom BOOTSTRAP.md is preserved as an agent file while empty/seeded BOOT.md is not", () => {
    const pkg = parsePackage([
      { name: "SOUL.md", text: "Custom agent." },
      { name: "USER.md", text: "- Name: Ana" },
      { name: "BOOTSTRAP.md", text: "My custom bootstrap instructions." },
    ]);
    expect(pkg.files.map((f) => [f.agent, f.path])).toEqual([["main", "BOOTSTRAP.md"]]);
  });

  test("channel agent deduplication keeps first entry and preserves order via Set", () => {
    const bundle = parsePackage([
      {
        name: "team.openmaus.json",
        text: JSON.stringify({
          format: "openmaus.package",
          version: 2,
          package: {
            name: "Desk",
            slug: "desk",
            agents: [
              { key: "a1", name: "A1", role: "Lead", soul: "Lead." },
              { key: "a2", name: "A2", role: "Ops", soul: "Ops." },
            ],
            rooms: [
              {
                key: "r1",
                name: "general",
                defaultResponder: "a1",
                members: ["a1", "a2", "a1", "missing", "a2"],
              },
            ],
          },
        }),
      },
    ]).bundle;
    expect(bundle.channels[0]?.agents).toEqual([
      { key: "a1", autoReply: true },
      { key: "a2", autoReply: false },
    ]);
  });
});
