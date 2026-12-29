import { expect, test } from "bun:test";
import { ImportError, importFileCap, parseImport } from "../src/lib/import";
import { Draft, keyAllocator } from "../src/lib/import/shared";

function bundle(fields: object) {
  const text = JSON.stringify({
    format: "dougbot.bundle",
    version: 1,
    source: { app: "dougbot", ref: "desk" },
    ...fields,
  });
  return parseImport([{ name: "dougbot-export.json", text }]);
}

test("import keys take the first free suffix even across literal names and split notes", () => {
  for (const sep of ["-", "~"] as const) {
    const choices = ["one", `one${sep}2`, `one${sep}3`, `one${sep}2${sep}2`];
    for (let i = 0; i < 4096; i++) {
      const allocate = keyAllocator(sep);
      const used = new Set<string>();
      for (let j = 0; j < 6; j++) {
        const base = choices[(i >> (2 * j)) & 3] ?? "";
        const preferred = sep === "~" && j === 3 ? `${base}~4` : base;
        let key = preferred;
        for (let n = 2; used.has(key); n++) key = base + sep + n;
        expect(allocate(base, preferred)).toBe(key);
        used.add(key);
      }
    }
  }
});

test("exported agents refer only to retained skills at the server's 300-skill limit", () => {
  for (const length of [299, 300, 301, 315]) {
    const names = Array.from({ length }, (_, i) => `skill-${i}`);
    const result = bundle({
      skills: names.map((key) => ({ key, markdown: `---\nname: ${key}\ndescription: Hello\n---\n\nBody` })),
      agents: [{ key: "one", name: "One", skills: names.slice().reverse() }],
    });
    expect(result.skills.map((s) => s.key)).toEqual(names.slice(0, 300));
    expect(result.agents[0]?.skills).toEqual(names.slice(0, 300).reverse());
    expect(result.leftOut.filter((row) => row.kind === "skill").map((row) => row.label)).toEqual(names.slice(300));
  }
});

test("f7ef1fc8c7 changing guessed export ids preserves agent, routine and note identity", () => {
  function identity(ref: string, name: string) {
    const result = bundle({
      source: { app: "Other Product", ref },
      agents: [{ key: ref, name }],
      routines: [{ key: ref, name: "Daily", agent: ref, prompt: "Update", trigger: { cron: "0 9 * * *" } }],
      notes: [{ key: ref, agent: ref, content: "Same fact" }],
    });
    const key = result.agents[0]?.key;
    expect(result.routines[0]?.agent).toBe(key);
    expect(result.notes[0]?.agent).toBe(key);
    return [result.source.ref, key, result.routines[0]?.key, result.notes[0]?.key];
  }
  for (const name of ["André", "Team Alpha", "A-1"])
    for (const ref of ["agent_2", "bot", "new/42"]) expect(identity(ref, name)).toEqual(identity("old", name));
});

test("1a2a22bafd a connection uses its trimmed server name or hostname and merges agents in encounter order", () => {
  for (const name of ["CRM", "  HR  ", " "])
    for (const host of ["a.example", "b.example"]) {
      const draft = new Draft([], {});
      for (const agent of ["first", "next", "first"]) draft.connection(name, `https://${host}/path?x=1#notes`, [agent]);
      expect(draft.todo).toEqual([
        { kind: "connection", label: name.trim() || host, url: `https://${host}/path`, agents: ["first", "next"] },
      ]);
    }
});

test("4666e0abe5 oversized unread files identify the relevant manifest or ordinary file limit", () => {
  for (const name of [
    "sub/notes.md",
    "agent.json",
    "dougbot-export.json",
    "nested/openbot-transfer.json",
    "team.openmaus.json",
  ]) {
    const max =
      (name.includes("export") || name.includes("transfer") || name.includes("openmaus") ? 32 : 4) * 1024 * 1024;
    expect(importFileCap(name)).toBe(max);
    for (const size of [max, max + 1, max * 2]) {
      try {
        parseImport([{ name, text: "", size }]);
        throw new Error("empty import accepted");
      } catch (error) {
        if (!(error instanceof ImportError)) throw error;
        expect(error.code).toBe(size > max ? "tooLarge" : "empty");
        expect(error.limit).toEqual(size > max ? { kind: "file", name, max, have: size } : undefined);
      }
    }
  }
});
