import { expect, test } from "bun:test";
import { channelById, channelOptions, resolveChannelRef } from "../src/lib/channel-refs";
import { createMentionSearch } from "../src/lib/mention-options";

function channels(n: number) {
  return Object.freeze(
    Array.from({ length: n }, (_, i) =>
      Object.freeze({
        id: String(i % 17),
        name: ["123", "aa", "ba", "ab", "b-a", "constructor", "ab", "123-a"][i % 8] ?? "",
        isMember: i % 3 === 1,
      }),
    ),
  );
}

test("channel ranking agrees with a full stable sort before and after the first empty query", () => {
  for (const n of [0, 1, 7, 8, 9, 23, 24, 25, 300]) {
    const rows = channels(n);
    for (const query of ["a", "1", "", "a", "B", "ab", "123", "c", "-", "z", "\0", "a\0b", ""]) {
      const q = query.toLowerCase();
      const rank = (name: string, member: boolean) => (name.startsWith(q) ? 0 : 2) + Number(!member);
      const full = rows
        .filter((c) => /[a-z]/.test(c.name) && c.name.includes(q))
        .sort((a, b) => rank(a.name, a.isMember) - rank(b.name, b.isMember) || a.name.localeCompare(b.name));
      for (const limit of [-2, 0, 1, 8, 9, n + 1]) {
        const picked = channelOptions(query, rows, limit);
        const wanted = full.slice(0, limit);
        expect(picked.length).toBe(wanted.length);
        expect(picked.every((c, i) => c === wanted[i])).toBe(true);
      }
    }
  }
});

test("saved ids precede reused names, first match survives indexing, new snapshots invalidate both indexes", () => {
  for (const n of [1, 23, 24, 25, 100]) {
    const rows = channels(n);
    for (const list of [rows, [...rows].reverse(), rows.slice(1)]) {
      for (const name of ["CONSTRUCTOR", "__proto__", "ab", "missing"]) {
        const key = name.toLowerCase();
        const current = list.find((c) => c.name === key);
        for (const id of ["", "0", "16", "gone"]) {
          const saved = list.find((c) => c.id === id);
          const refs = id ? { [key]: id } : Object.create({ [key]: "inherited" });
          expect(channelById(list, id)).toBe(saved);
          const ref = resolveChannelRef(name, refs, list);
          expect(ref?.id).toBe(id || current?.id);
          expect(ref?.known).toBe(id ? (saved ?? null) : current);
        }
      }
    }
  }
  expect(resolveChannelRef("constructor", {}, [])).toBeNull();
});

test("a reused large snapshot needs no row scans for misses or late matches", () => {
  let reads = 0;
  const rows = Array.from({ length: 300 }, (_, i) => ({
    get id() {
      reads++;
      return String(i);
    },
    get name() {
      reads++;
      return `a${i}`;
    },
  }));
  function visit() {
    for (const id of ["299", "missing"]) {
      resolveChannelRef("a299", { a299: id }, rows);
      resolveChannelRef(`a${id}`, {}, rows);
    }
  }
  visit();
  reads = 0;
  visit();
  expect(reads).toBeLessThanOrEqual(1);
});

test("mention misses defer labels and membership, sorting by label leaves raw names searchable", () => {
  for (const n of [2, 6, 25, 300]) {
    let labels = 0;
    let lookups = 0;
    class Members extends Set<string> {
      override has(key: string) {
        lookups++;
        return super.has(key);
      }
    }
    const agents = Array.from({ length: n }, (_, i) => ({
      id: String(i),
      name: i % 2 ? "Ágata" : "Bia",
      handle: `a${i}`,
    }));
    const input = {
      agents,
      people: [{ userId: "x", name: "Dani", handle: "d", email: "secret@example.test" }],
      meId: null,
      members: new Members(),
      agentLabel(name: string) {
        labels++;
        return name === "Bia" ? "A" : "Z";
      },
    };
    const search = createMentionSearch(input);
    for (const q of ["absent", "zzz", "z"]) expect(search(q)).toEqual([]);
    expect([labels, lookups]).toEqual([0, 0]);
    expect(search("")[0]?.name).toBe("Bia");
    expect(search("agata")[0]?.name).toBe("Ágata");
    expect(search("example")[0]?.match).toBeNull();
    expect([labels, lookups]).toEqual([n, n + 1]);
    expect(createMentionSearch({ ...input, members: new Set(["agent:1"]) })("")[0]?.key).toBe("agent:1");
  }
});
