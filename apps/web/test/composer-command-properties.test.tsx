import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { CONTEXT_LIMITS, contextSize } from "@dougbot/client/lib/context-limits";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedDm, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(cleanup);

async function conversation(parallel = false) {
  const state = seedState();
  const api = createFakeApi(state);
  let opened = 0;
  if (parallel) {
    const base = seedDm(state, { type: "agent", id: ADA_ID });
    const first = { id: base, name: null, title: "First", used: true, startedAt: "2026-01-01T00:00:00Z" };
    const entries = [first];
    api.dms.tabs = async () => ({ tabs: entries.slice() });
    api.dms.open = async () => {
      const id = `next-${++opened}`;
      entries.push({ ...first, id, title: "Another" });
      return { channelId: id };
    };
  }
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
  await settle(8);
  const input = screen().getByRole("combobox", { name: "Mensagem para Ada" });
  const send = async (value: string) => {
    await act(async () =>
      fireEvent.change(input, { target: { value, selectionStart: value.length, selectionEnd: value.length } }),
    );
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    await settle(5);
  };
  return {
    send,
    opened: () => opened,
    calls: (method: string) => state.calls.filter((c) => c.method === method).map((c) => c.args),
  };
}

test("every context window from the settings can also be chosen with the command", async () => {
  const { send, calls } = await conversation();
  let writes = 0;
  for (const size of CONTEXT_LIMITS) {
    for (const arg of [String(size), contextSize(size).toLowerCase(), contextSize(size)]) {
      await send(`/autocompact ${arg}`);
      const saved = calls("agents.setBrain");
      expect(saved).toHaveLength(++writes);
      expect(saved.at(-1)).toEqual([ORG_ID, ADA_ID, { autoCompact: true, contextTokens: size }]);
    }
  }
  expect(calls("chat.post")).toHaveLength(0);
});

test("unknown limits open settings without changing the saved window", async () => {
  for (const arg of ["constructor", "__proto__", "infinite", "128kk", "0", "123.45"]) {
    const { send, calls } = await conversation();
    await send(`/autocompact ${arg}`);
    expect(calls("agents.setBrain")).toHaveLength(0);
    expect(document.querySelector('[data-card-title-key="slashCard.context.title"]')).not.toBeNull();
    expect(calls("chat.post")).toHaveLength(0);
    cleanup();
  }
});

test("a fast status request is read-only and setting effort or a model runs once", async () => {
  const { send, calls } = await conversation();
  await send("/fast status");
  expect(calls("agents.setBrain")).toHaveLength(0);
  for (const effort of ["low", "medium", "high", "xhigh", "max", "auto"]) await send(`/effort ${effort.toUpperCase()}`);
  expect(calls("agents.setBrain")).toEqual(
    ["low", "medium", "high", "xhigh", "max", "auto"].map((effort) => [ORG_ID, ADA_ID, { effort }]),
  );
  await send("/model Foo-Bar");
  expect(
    [...calls("agents.update"), ...calls("agents.setBrain")].filter((args) => (args[2] as { model?: string }).model),
  ).toEqual([[ORG_ID, ADA_ID, { model: "Foo-Bar" }]]);
  expect(calls("chat.post")).toHaveLength(0);
});

import { array, bool, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { skillSuggestions, wikiSuggestions } from "@/lib/composer-search";

test("bounded results preserve the full stable ranking and enabled scope", () => {
  const word = pick(["Guia", "guia", "Guia rápido", "pré-guia", "guiá", "G", "a", "A x", "é", "𐐀", "", "İ"]);
  forAll(
    tuple(array(tuple(word, word, bool), { max: 60 }), pick(["  guia ", "G", "é", "a", "i", "𐐨", " ", "a g", "X"])),
    ([items, raw]) => {
      const rows = Object.freeze(
        items.map(([title, description, enabled], id) =>
          Object.freeze({ title, name: title, description, enabled, id }),
        ),
      );
      const q = raw.trim().toLowerCase();
      const matches = rows.filter((p) => p.title.toLowerCase().includes(q));
      expect(wikiSuggestions(rows, raw, "source")).toEqual(matches.slice(0, 8));
      const later = (p: (typeof rows)[number]) => Number(!p.title.toLowerCase().startsWith(q));
      expect(wikiSuggestions(rows, raw)).toEqual(matches.sort((a, b) => later(a) - later(b)).slice(0, 8));
      for (const scope of ["agent", "org"] as const) {
        const visible = rows
          .filter((s) => scope === "org" || s.enabled)
          .filter((s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q));
        for (const n of [8, 12] as const) expect(skillSuggestions(rows, raw, scope, n)).toEqual(visible.slice(0, n));
      }
    },
  );
});

test("late prefixes evict earlier substrings and a full set of first choices stops the scan", () => {
  const prefix = Array.from({ length: 8 }, (_, id) => ({ title: `guide${id}` }));
  const other = prefix.map((p) => ({ title: `the ${p.title}` }));
  const tail = {
    get title(): string {
      throw Error("read past the limit");
    },
  };
  expect(wikiSuggestions([...other, ...prefix, tail], "guide")).toEqual(prefix);
  expect(wikiSuggestions([...other, tail], "guide", "source")).toEqual(other);
  const enabled = Array.from({ length: 12 }, (_, id) => ({ name: `x${id}`, description: "guide", enabled: true }));
  expect(
    skillSuggestions(
      [
        ...enabled,
        {
          get name(): string {
            throw Error("unexpected skill");
          },
          description: "",
          enabled: true,
        },
      ],
      "guide",
      "agent",
      12,
    ),
  ).toEqual(enabled);
});

test("each new tab command posts only its argument once in the new conversation", async () => {
  for (const command of ["/new", "/nova", "/CLEAR"]) {
    const { send, opened, calls } = await conversation(true);
    await send(`${command} First\nsecond`);
    await settle(10);
    expect(opened()).toBe(1);
    expect(calls("chat.post")).toEqual([[ORG_ID, "next-1", expect.objectContaining({ body: "First\nsecond" })]]);
    cleanup();
  }
});
