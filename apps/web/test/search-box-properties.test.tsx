import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { SearchHit } from "@dougbot/client";
import { ENGLISH_SEARCH_WORDS, SEARCH_HAS, type SearchChip, searchWords } from "@dougbot/client/lib/search-filters";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { I18nextProvider } from "react-i18next";
import { HeaderSearch } from "@/components/search/HeaderSearch";
import { SearchBox } from "@/components/search/SearchBox";
import { HeaderSearchContext } from "@/hooks/header-search-context";
import {
  hitLink,
  readRecent,
  recentKeyFor,
  useWorkspaceSearch,
  type WorkspaceSearch,
} from "@/hooks/useWorkspaceSearch";
import { ADA_ID, createFakeApi, ENG_ID, seedDm, seedState } from "./fake-api";
import { createI18n } from "./i18n";
import { renderPage, settle } from "./render";

afterEach(cleanup);
const i18n = createI18n("pt-BR");
const pt = searchWords(i18n.t);
function field(text: string, compact = false, recent: string[] = []) {
  let picked: SearchChip[] = [],
    query = "",
    chosen = "";
  const view = render(
    <I18nextProvider i18n={i18n}>
      <SearchBox
        compact={compact}
        chips={[]}
        onChipsChange={(v) => {
          picked = v;
        }}
        text={text}
        onTextChange={(v) => {
          query = v;
        }}
        onSubmit={() => {}}
        directory={{ actors: [], places: [] }}
        words={pt}
        recent={recent.map((key) => ({ key, label: key, chips: [], text: key }))}
        onPickRecent={(v) => {
          chosen = v.key;
        }}
        onClearRecent={() => {}}
      />
    </I18nextProvider>,
  );
  const box = view.getByRole("combobox");
  fireEvent.focus(box);
  return {
    key: (key: string) => fireEvent.keyDown(box, { key }),
    result: () => ({ picked, query, chosen }),
    unmount: view.unmount,
  };
}
test("a complete value wins over the default option, but explicit arrow navigation still wins", () => {
  exhaust(
    product([pt, ENGLISH_SEARCH_WORDS], [":", "："], [...SEARCH_HAS, "person", "agent"] as const, [false, true]),
    ([words, sep, value, move]) => {
      const op = value === "person" || value === "agent" ? "author" : "has";
      const options: readonly string[] = op === "has" ? SEARCH_HAS : ["person", "agent"];
      const word = value === "person" || value === "agent" ? words.author[value] : words.has[value];
      const f = field(`note ${words.ops[op]}${sep}${word.toUpperCase()}`);
      if (move) f.key("ArrowDown");
      f.key("Enter");
      const expected = move ? options[(options.indexOf(value) + 1) % options.length] : value;
      expect(f.result().picked).toHaveLength(1);
      expect(f.result().picked[0]).toMatchObject({ op, value: expected });
      expect(f.result().query).toBe("note ");
      f.unmount();
    },
  );
});
test("f6600c83ca: arrows in either empty menu reach filters and each recent query in order", () => {
  exhaust(product([false, true], [1, 3, 8]), ([compact, n]) => {
    const rows = Array.from({ length: n }, (_, i) => `search ${i}`);
    const f = field("", compact, rows);
    f.key("ArrowDown");
    f.key("Enter");
    expect(f.result().query).toBe(`${pt.ops.from}:`);
    f.unmount();
    for (let i = 0; i < n; i++) {
      const menu = field("", compact, rows);
      for (let k = i; k < n; k++) menu.key("ArrowUp");
      menu.key("Enter");
      expect(menu.result().chosen).toBe(rows[i] ?? "");
      menu.unmount();
    }
  });
});
test("7ae96f76ce: only replies bypass the DM timeline and a missing conversation has no link", () => {
  exhaust(
    product(["agent", "person"] as const, [true, false], [null, "root", "reply"]),
    ([type, tabbed, messageId]) => {
      const hit = { kind: "message", messageId, threadId: "root" } as SearchHit;
      const dm = { type, id: "other", tabbed };
      expect(hitLink("o", hit, undefined, dm)).toBeNull();
      const link = hitLink("o", hit, "c", dm);
      expect(link?.to).toBe(
        messageId === "reply"
          ? "/org/$orgId/threads/$threadId"
          : type === "person"
            ? "/org/$orgId/dm/person/$userId"
            : tabbed
              ? "/org/$orgId/c/$channelId"
              : "/org/$orgId/dm/agent/$agentId",
      );
      expect(link?.search).toEqual(messageId ? { m: messageId } : {});
    },
  );
});

test("f5be39309a: recent queries reopen each exact tab, even after a rename, or disappear when access ends", () => {
  const channel = { id: "channel", name: "Ada" };
  const directory = { actors: [], places: [channel] };
  const ids = ["base", "first", "second"];
  exhaust(product(ids, ["", "note", "a:b"], ["Ada", "New name", 'With "quotes"']), ([id, text, name]) => {
    const place = { id, name: "Ada", dm: true };
    const key = recentKeyFor(
      [
        { op: "in", place },
        { op: "has", value: "file" },
      ],
      text,
    );
    const [entry] = readRecent(key, directory, pt, (c) => (ids.includes(c) ? { ...place, id: c, name } : undefined));
    expect(entry?.chips).toEqual([
      { op: "in", place: { ...place, name } },
      { op: "has", value: "file" },
    ]);
    expect(entry?.label).not.toContain("\0");
    expect(entry?.text).toBe(text);
    expect(readRecent(key, directory, pt, () => undefined)).toEqual([]);
    expect(readRecent(key, directory, pt, () => directory.places[0])).toEqual([]);
  });
  const old = "in:Ada foo";
  expect(readRecent(old, directory, pt, () => undefined)[0]?.chips).toEqual([{ op: "in", place: channel }]);
});

test("eb99c92dd9: each initial conversation stays idle until shown, then restores its own recent search", async () => {
  const state = seedState();
  const base = seedDm(state, { type: "agent", id: ADA_ID }, { body: "zebra" });
  const dm = state.dms.find((d) => d.channelId === base);
  if (!dm) throw new Error("Missing DM");
  const ids = [base, "first", "second"];
  Object.assign(dm, { tabs: ids.slice(1).map((channelId) => ({ channelId, unread: 0, lastMessage: null })) });
  const api = createFakeApi(state);
  let ws!: WorkspaceSearch;
  function Probe() {
    ws = useWorkspaceSearch(true);
    return null;
  }
  const queries = () => state.calls.filter((c) => c.method === "search.query");
  localStorage.clear();
  try {
    await renderPage(<Probe />, { org: true, api });
    await settle(6);
    for (const id of ids) {
      const place = ws.placeOf(id);
      if (!place?.dm) throw new Error("Missing tab");
      const count = queries().length;
      await act(async () => ws.setChips([{ op: "in", place }]));
      await settle(4);
      expect(queries().length).toBe(count);
      await act(async () => ws.setShown(true));
      await settle(4);
      expect(queries().length).toBeGreaterThan(count);
      await act(async () => ws.remember());
      await act(async () => {
        ws.setShown(false);
        ws.clear();
      });
      await settle(3);
    }
    expect(ws.recent).toHaveLength(ids.length);
    for (const [index, row] of ws.recent.entries()) {
      await act(async () => ws.pickRecent(row));
      const place = ws.placeOf(ids[ids.length - 1 - index]);
      if (!place) throw new Error("Missing recent tab");
      expect(ws.chips).toEqual([{ op: "in", place }]);
    }
  } finally {
    localStorage.clear();
  }
});

test("40a1a8696a: closing results restores the icon only for an empty search with focus elsewhere", async () => {
  const field = { current: null };
  const carry = { current: null };
  let setResults: (show: boolean) => void = () => {};
  function Probe() {
    const [show, setShow] = useState(false);
    setResults = setShow;
    const ws = useWorkspaceSearch(true);
    return (
      <HeaderSearchContext.Provider value={{ ...ws, field, carry }}>
        <HeaderSearch channelId={ENG_ID} onOpen={() => setShow(true)} searching={show} />
        <button type="button">Outside</button>
      </HeaderSearchContext.Provider>
    );
  }
  const page = await renderPage(<Probe />, { org: true, api: createFakeApi(seedState()) });
  await settle(5);
  const outside = page.getByText("Outside");
  for (const value of ["", " ", "\t", "a", "漢", " 👋 "])
    for (const leave of [true, false]) {
      await act(async () => setResults(true));
      const box = page.getByRole("combobox");
      await act(async () => box.focus());
      fireEvent.change(box, { target: { value: "initial" } });
      fireEvent.change(box, { target: { value } });
      if (leave) await act(async () => outside.focus());
      expect(page.queryByRole("combobox")).toBeTruthy();
      await act(async () => setResults(false));
      const closed = leave && !value.trim();
      expect(!!page.queryByRole("combobox")).toBe(!closed);
      expect(!!page.container.querySelector(".channel__search-icon")).toBe(closed);
      expect(document.activeElement === (leave ? outside : box)).toBe(true);
    }
});
