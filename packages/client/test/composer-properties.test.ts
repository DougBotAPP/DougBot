import { expect, test } from "bun:test";
import { channelQuery } from "@dougbot/tokens/channel-refs";
import { insertSuggestion, mentionQuery } from "@dougbot/tokens/composer";
import { forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { createMentionSearch, fold } from "../src/lib/mention-options";
import {
  COMPOSER_SLASH_COMMANDS,
  detectSkillTrigger,
  parseChatCommand,
  rankSlashCommands,
} from "../src/lib/slash-commands";

test("only catalog commands and aliases parse, with matching names ranked first", () => {
  const catalog = COMPOSER_SLASH_COMMANDS.map((c) => ({ ...c, key: c.id, label: c.command }));
  const names = new Set<string>();
  for (const c of catalog)
    for (const name of [c.command, ...(c.aliases ?? [])]) {
      expect(names.has(name)).toBe(false);
      names.add(name);
      for (const arg of ["", "one two", "a\nb"]) {
        const result = parseChatCommand(` ${name.toUpperCase()} ${arg}  `);
        expect([result?.command, result?.arg]).toEqual([c.id, arg]);
        expect(rankSlashCommands(catalog, name)[0]?.key).toBe(c.id);
      }
    }
  for (const key of Object.getOwnPropertyNames(Object.prototype)) {
    if (!names.has(`/${key.toLowerCase()}`)) expect(parseChatCommand(`/${key} arg`)).toBeNull();
  }
});

test("dollar trigger spans exactly the query even with embedded dollar signs and a long prefix", () => {
  forAll(
    tuple(int(0, 200), pick(["", "a$b", "$", "🚀$$", "20/mo", "b".repeat(150)]), pick(["", " tail", "!!", "  tail"])),
    ([n, query, tail]) => {
      const left = `${"z".repeat(n)} ( `;
      const before = `${left}$${query}`;
      const hit = detectSkillTrigger(before + tail, before.length);
      if (query === "20/mo") return expect(hit).toBeNull();
      expect(hit).toEqual({ mode: "dollar", start: left.length, end: before.length, query });
      if (!hit) throw new Error("Missing skill");
      expect(insertSuggestion(before + tail, hit, "$", "run")).toEqual({
        text: `${left}$run ${tail.replace(/^ /, "")}`,
        caret: left.length + 5,
      });
    },
  );
});

test("the bounded scans include the left boundary even at the maximum Unicode length", () => {
  for (const [marker, detect, letter, limit] of [
    ["@", mentionQuery, "𐐀", 32],
    ["@", mentionQuery, "á", 32],
    ["#", channelQuery, "a", 80],
  ] as const) {
    for (const n of [0, 1, limit - 1, limit, limit + 1])
      for (const sep of ["", "(", "\n", " ", "x"]) {
        const left = sep ? "x".repeat(256) + sep : "";
        const query = letter.repeat(n);
        const before = left + marker + query;
        expect(detect(`${before} after`, before.length)).toEqual(
          n > limit || sep === "x" ? null : { start: left.length, query },
        );
      }
  }
});

test("bounded buckets reproduce a full stable sort for every group, tie and limit", () => {
  forAll(
    tuple(int(1, 75), int(0, 32), int(1, 7), pick(["jo", "a", "á", "agent", "é", "alias", "nope", "", "5"])),
    ([n, limit, step, q]) => {
      const agents = Array.from({ length: n }, (_, i) => ({
        id: String(i),
        name: i % 3 ? "João" : "Ana",
        handle: `agent${i}`,
        canTalk: i % 5 !== 0,
      }));
      const people = agents.map(({ id, name }) => ({ userId: id, name, handle: `p${id}`, email: `alias${id}@local` }));
      const members = new Set(agents.flatMap(({ id }, i) => (i % step ? [] : [`agent:${id}`, `person:${i + 1}`])));
      const search = createMentionSearch({ agents, people, meId: "0", members, limit });
      for (const raw of [q, "", "a", q]) {
        const query = fold(raw);
        const expected = [
          ...agents.filter((a) => a.canTalk).map((a) => ({ ...a, key: `agent:${a.id}`, email: "" })),
          ...people.slice(1).map((p) => ({ ...p, key: `person:${p.userId}` })),
        ].filter((o) => fold(`${o.name} ${o.handle} ${o.email}`).includes(query));
        const prefix = (o: { name: string; handle: string }) =>
          Number([o.name, o.handle].some((v) => fold(v).startsWith(query)));
        expected.sort(
          (a, b) =>
            Number(members.has(b.key)) - Number(members.has(a.key)) ||
            prefix(b) - prefix(a) ||
            a.name.localeCompare(b.name),
        );
        const actual = search(raw);
        expect(actual.map((o) => o.key)).toEqual(expected.slice(0, limit).map((o) => o.key));
        for (const row of actual)
          if (row.match) expect(fold(row[row.match.in].slice(row.match.start, row.match.end))).toBe(query);
      }
    },
  );
});

test("case folding and highlights preserve source offsets across composed and decomposed names", () => {
  for (const name of ["ASCII", "João", "JOA\u0303O", "İstanbul", "Á👩‍💻", "𐐀", "Hangul 한글"]) {
    const expected = name
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    expect(fold(name)).toBe(expected);
    const search = createMentionSearch({
      agents: [{ id: "agent", name, handle: "xyz" }],
      people: [],
      meId: null,
      members: null,
    });
    const row = search(expected)[0];
    expect(row?.name).toBe(name);
    expect(row?.match).toEqual(expected.length === name.length ? { in: "name", start: 0, end: name.length } : null);
  }
});

import { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { ApiClient } from "../src/api/client";
import { keys } from "../src/api/keys";
import { brainCommand, watchSchedule } from "../src/lib/brain-commands";

test("brain writes refresh only their own successful views and keep model casing", async () => {
  for (const channelId of ["room", undefined])
    for (const brain of ["model", "codex"])
      for (const fail of [false, true]) {
        const qc = new QueryClient();
        const views = [
          keys.agentBrain("org", "a"),
          keys.agents("org"),
          ["org", "org", "channel", "room", "context-status"],
          keys.agentBrain("other", "a"),
          keys.agentBrain("org", "b"),
        ];
        for (const key of views) qc.setQueryData(key, true);
        const writes: unknown[] = [];
        const write =
          (op: string) =>
          async (...args: unknown[]) => {
            writes.push([op, ...args]);
            if (fail) throw Error("write failed");
          };
        const api = {
          agents: {
            brain: async () => ({ brain, speed: "fast" }),
            update: write("update"),
            setBrain: write("setBrain"),
          },
        } as unknown as ApiClient;
        const target = { api, qc, t: ((s: string) => s) as TFunction, orgId: "org", agentId: "a", channelId };
        for (const [command, arg] of [
          ["effort", "constructor"],
          ["autocompact", "bad"],
          ["model", ""],
        ] as const) {
          expect(await brainCommand(target, command, arg)).toBeNull();
        }
        expect(await brainCommand(target, "fast", "STATUS")).toBe("composer.slash.toast.fastOn");
        expect(writes).toEqual([]);
        const stale = () => views.map((k) => qc.getQueryState(k)?.isInvalidated);
        expect(stale()).toEqual(views.map(() => false));
        const result = brainCommand(target, "model", "Special-X");
        if (fail) await expect(result).rejects.toThrow("write failed");
        else expect(await result).toBe("composer.slash.toast.modelUpdated");
        expect(writes).toEqual([[brain === "model" ? "update" : "setBrain", "org", "a", { model: "Special-X" }]]);
        expect(stale()).toEqual(views.map((_, i) => !fail && i < (channelId ? 3 : 1)));
        qc.clear();
      }
});

test("watch only schedules a full ronda instruction", () => {
  forAll(
    tuple(pick(["off", "daily", "hourly", "three_daily"] as const), pick([" ", "\t", "  ", "\n"])),
    ([value, gap]) => {
      const arg = `RONDA${gap}${value.toUpperCase()}`;
      expect(watchSchedule(arg)).toBe(value);
      for (const other of [value, `x${arg}`, `${arg} extra`, `${arg}s`]) expect(watchSchedule(other)).toBeUndefined();
    },
  );
});
