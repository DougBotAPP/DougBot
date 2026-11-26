import { expect, test } from "bun:test";
import { firstRunChoices, firstRunScreen, typedEmails } from "../../src/features/onboarding/logic";

const gallery = [
  { id: "agency", name: "Agência", sub: "Conteúdo e clientes", team: { agents: [{ name: "Rosa", handle: "rosa" }] } },
  { id: "store", name: "Loja", sub: "Vendas", team: { agents: [{ name: "Sony", handle: "sony" }] } },
  { id: "doug", name: "Doug (old server)", sub: "", team: { agents: [] } },
];
const doug = {
  name: "Time Doug",
  sub: "Completo",
  members: [
    { name: "Doug", handle: "doug", rightHand: true },
    { name: "Ada", handle: "ada" },
  ],
};

test("the ready-made teams: the business's first and marked, else the Doug team whole first", () => {
  const forStore = firstRunChoices(doug, gallery, "store");
  expect(forStore.map((c) => [c.id, c.recommended])).toEqual([
    ["store", true],
    ["doug", false],
    ["agency", false],
  ]);
  const none = firstRunChoices(doug, gallery, null);
  expect(none.map((c) => [c.id, c.recommended])).toEqual([
    ["doug", true],
    ["agency", false],
    ["store", false],
  ]);
  // The Doug team lists its agents without the Doug himself; a personal workspace gets the gallery alone.
  expect(none[0]?.agents.map((a) => a.handle)).toEqual(["ada"]);
  expect(firstRunChoices(null, gallery, null).map((c) => c.id)).toEqual(["agency", "store"]);
});

test("the screens from where the rail stands: the type first, the company once Profissional or made", () => {
  expect(firstRunScreen("name", false, false)).toBe("type");
  expect(firstRunScreen("name", false, true)).toBe("company");
  expect(firstRunScreen("name", true, false)).toBe("company");
  expect(firstRunScreen("team", true, false)).toBe("template");
  expect(firstRunScreen("ai", true, false)).toBe("ai");
  expect(firstRunScreen("people", true, false)).toBe("people");
  expect(firstRunScreen("open", true, false)).toBe("open");
});

test("the people's addresses: split on commas, spaces and lines, each once, only real ones", () => {
  expect(typedEmails(" Ana@Empresa.com, caio@empresa.com\nana@empresa.com; nada")).toEqual([
    "ana@empresa.com",
    "caio@empresa.com",
  ]);
  expect(typedEmails("")).toEqual([]);
});
