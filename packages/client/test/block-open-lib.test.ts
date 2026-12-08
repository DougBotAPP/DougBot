import { describe, expect, test } from "bun:test";
import { blockOpenPhone, blockOpenWeb } from "../src/lib/block-open";

const A = "0190f0c2-1111-7000-8000-000000000001";
const C = "0190f0c2-2222-7000-8000-000000000002";

describe("a card's open buttons (docs/adr/doug-0020-doug-sector-cards.md)", () => {
  test("a WhatsApp conversation on the web and on the phone", () => {
    expect(blockOpenWeb("o", { place: "whatsapp", id: A, sub: C })).toEqual({
      kind: "app",
      path: "/org/o/whatsapp",
      search: { account: A, chat: C },
    });
    expect(blockOpenPhone({ place: "whatsapp", id: A, sub: C })).toEqual({
      kind: "app",
      path: "/whatsapp/chat",
      search: { account: A, chat: C },
    });
    expect(blockOpenPhone({ place: "whatsapp", id: A })).toEqual({ kind: "app", path: `/whatsapp/${A}` });
  });

  test("an id that isn't one opens the list; an address that isn't https opens nothing", () => {
    expect(blockOpenWeb("o", { place: "whatsapp", id: "../x" })).toEqual({ kind: "app", path: "/org/o/whatsapp" });
    expect(blockOpenWeb("o", { place: "task", id: "12" })).toEqual({ kind: "app", path: "/org/o/issues/12" });
    expect(blockOpenPhone({ place: "review", id: "nope" })).toEqual({ kind: "app", path: "/reviews" });
    expect(blockOpenWeb("o", { place: "link", href: "javascript:alert(1)" })).toBeNull();
    expect(blockOpenPhone({ place: "link", href: "https://meet.google.com/x" })).toEqual({
      kind: "outside",
      href: "https://meet.google.com/x",
    });
    expect(blockOpenPhone({ place: "calendar" })).toBeNull();
  });
});

describe("a content block's card in Gestão (docs/adr/doug-0152-jev-content-pipeline.md)", () => {
  const CARD = "0190f0c2-3333-7000-8000-000000000003";

  test("the client's board opens on its plan with the card, on the web", () => {
    expect(blockOpenWeb("o", { place: "portal", id: "cafe-aurora", sub: CARD })).toEqual({
      kind: "app",
      path: "/org/o/portal",
      search: { client: "cafe-aurora", tab: "plan", card: CARD },
    });
    // The bridge's own card ids open too.
    expect(blockOpenWeb("o", { place: "portal", id: "cafe-aurora", sub: "c-1a2b3c4d" })).toMatchObject({
      search: { card: "c-1a2b3c4d" },
    });
    expect(blockOpenWeb("o", { place: "portal", id: "cafe-aurora" })).toEqual({
      kind: "app",
      path: "/org/o/portal",
      search: { client: "cafe-aurora", tab: "plan" },
    });
  });

  test("the card's own screen on the phone, its client along", () => {
    expect(blockOpenPhone({ place: "portal", id: "cafe-aurora", sub: CARD })).toEqual({
      kind: "app",
      path: `/portal/card/${CARD}`,
      search: { client: "cafe-aurora" },
    });
    expect(blockOpenPhone({ place: "portal", id: "cafe-aurora" })).toEqual({
      kind: "app",
      path: "/portal/client/cafe-aurora",
    });
  });

  test("a client or a card that isn't one opens no more than the board, and never another path", () => {
    for (const id of [undefined, "", "../admin", "Cafe Aurora", "-cafe", "a".repeat(65)]) {
      expect(blockOpenWeb("o", { place: "portal", id, sub: CARD })).toEqual({ kind: "app", path: "/org/o/portal" });
      expect(blockOpenPhone({ place: "portal", id, sub: CARD })).toEqual({ kind: "app", path: "/portal" });
    }
    for (const sub of ["../../x", "c-zz", "card-1", "1; drop"]) {
      expect(blockOpenWeb("o", { place: "portal", id: "cafe-aurora", sub })).toEqual({
        kind: "app",
        path: "/org/o/portal",
        search: { client: "cafe-aurora", tab: "plan" },
      });
      expect(blockOpenPhone({ place: "portal", id: "cafe-aurora", sub })).toEqual({
        kind: "app",
        path: "/portal/client/cafe-aurora",
      });
    }
  });
});
