import { expect, test } from "bun:test";
import type { Agent, Channel, DirectMessage, SearchHit } from "@dougbot/client";
import { array, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import {
  createChatPickers,
  filterResults,
  isEmpty,
  SEARCH_ACTIONS,
  SEARCH_FILTERS,
  searchCounts,
  searchResults,
} from "../../src/features/search/logic";
import { searchCancelVisible, searchShowsResults } from "../../src/ui/searchMode";

const actionLabels = { newConversation: "Conversar", newTask: "Tarefa", newAgent: "Agente" };
test("bounded search matches full scans for all groups, empty inputs, missing channels and late matches", () => {
  const value = pick(["", "a", " Í", "tá", "😀", "🇧🇷", "ΟΣ", "o", "Ana", "ação", "Ação", " a B", "東京", "Σ", "x"]);
  const fold = (s: string) =>
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();
  forAll(
    tuple(
      value,
      array(tuple(value, value, value), { max: 90 }),
      array(tuple(pick(["file", "message", "action", "context_item"]), pick([true, false])), { max: 180 }),
    ),
    ([q, rows, kinds]) => {
      const agents = rows.map(([name, role, handle], i) => ({ id: String(i), name, role, handle }) as Agent);
      const channels = rows.map(([name, topic], i) => ({ id: String(i), name, topic }) as Channel);
      const dms = agents.map((a) => ({ with: a, channelId: a.id }) as unknown as DirectMessage);
      const hits = kinds.map(
        ([kind, has], i) => ({ kind, channelIds: has ? ["c"] : [], messageId: String(i) }) as SearchHit,
      );
      const n = fold(q);
      const match = (s: string) => fold(s).includes(n);
      const r = searchResults(q, { actionLabels, agents, channels, dms, hits });
      expect(r).toEqual({
        actions: SEARCH_ACTIONS.filter((a) => match(actionLabels[a])),
        agents: agents.filter((a) => [a.name, a.role, a.handle].some(match)).slice(0, 8),
        channels: channels.filter((c) => [c.name, c.topic].some(match)).slice(0, 8),
        dms: dms.filter((d) => [d.with.name, d.with.handle ?? ""].some(match)).slice(0, 8),
        team: hits.filter((h) => n && h.kind === "action" && h.channelIds.length).slice(0, 20),
        messages: hits.filter((h) => n && h.kind === "message" && h.channelIds.length).slice(0, 20),
        files: hits.filter((h) => n && h.kind === "file").slice(0, 20),
      });
      for (const key of SEARCH_FILTERS) {
        const shown = filterResults(r, key);
        expect(isEmpty(shown)).toBe(Object.values(shown).every((list) => !list.length));
        expect(searchCounts(r)[key]).toBe(Object.values(shown).flat().length - shown.actions.length);
      }
    },
    { runs: 400 },
  );
});
test("the three conversation lists stop once all visible rows have been found", () => {
  let reads = 0;
  const rows = Array.from({ length: 500 }, (_, i) => ({
    id: String(i),
    get name() {
      reads++;
      return i % 2 ? "Ação" : "x";
    },
  }));
  const result = searchResults("acao", {
    actionLabels,
    agents: rows as Agent[],
    channels: rows as Channel[],
    dms: rows.map((withRow) => ({ with: withRow })) as DirectMessage[],
    hits: [],
  });
  expect(searchCounts(result).all).toBe(24);
  expect(reads).toBeLessThanOrEqual(48);
});

test("5d153a24fc: leaving search restores the list and clears Cancel, including after a lost blur", () => {
  forAll(tuple(pick([true, false]), array(pick(["", " ", "a", "é", "🎨", "\t"]))), ([focused, parts]) => {
    const value = parts.join("");
    expect(searchShowsResults({ focused, value })).toBe(focused || !!value.trim());
    expect(searchCancelVisible({ focused, value })).toBe(focused || !!value);
    for (const showCancel of [false, true])
      expect(searchCancelVisible({ focused, value, showCancel })).toBe(showCancel);
    const cleared = { focused: false, value: "" };
    expect(searchShowsResults(cleared)).toBe(false);
    expect(searchCancelVisible(cleared)).toBe(false);
  });
});

test("chat pickers only narrow complete pages on the same snapshot and folded prefix", () => {
  const word = pick(["Ação", "ABC", "aba", "Ação", "ΟΣΑ", "ΟΣ", "Ο", "漢字", "한", "😀", " a ", ""]);
  forAll(tuple(array(tuple(word, word), { max: 35 }), word), ([rows, q]) => {
    const pickers = createChatPickers();
    const agents = rows.map(([name, handle], i) => ({ id: String(i), name, handle, role: "abc" }) as Agent);
    const channels = rows.map(([name, topic], i) => ({ id: String(i), name, topic }) as Channel);
    const dms = agents.map((a) => ({ with: a, channelId: a.id }) as unknown as DirectMessage);
    const input = { actionLabels, agents, channels, dms, hits: [] };
    for (const s of ["Ο", "ΟΣ", "ΟΣΑ", q.slice(0, 1), q, `${q}a`, q, "", "a", "ab", "aba"]) {
      const result = searchResults(s, input, pickers);
      expect(result).toEqual(searchResults(s, input));
      result.channels.length = 0;
      result.agents.reverse();
      result.dms.pop();
    }
    const next = { ...input, agents: agents.toReversed(), channels: channels.toReversed(), dms: dms.toReversed() };
    expect(searchResults("aba", next, pickers)).toEqual(searchResults("aba", next));
  });
});
