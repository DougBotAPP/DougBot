import { describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { render } from "@testing-library/react";
import { viewCreativePart } from "../src/blocks/creative-review";
import { viewImpactPart } from "../src/blocks/impact-review";
import DougBot from "../src/brand/dougbot-avatar.js";
import { BOT_CORPOS, BOT_TEAM, DOUG_CABECA, DOUG_QUADRO, mixHex } from "../src/brand/dougbot-team-data";
import { botDoAgente, lookDoBot } from "../src/brand/dougbot-time";
import { countryFlagSvg, countryFlagUrl } from "../src/brand/flags";
import { DougApprove, DougNap, DougWalker } from "../src/components/DougScenes";
import { SectorMark } from "../src/components/SectorMark";
import { EMOJIS, emojiEntry, searchEmoji } from "../src/emoji-data";
import { BootIcon } from "../src/icons/BootIcon";
import { Icon } from "../src/icons/Icon";

describe("dougbot-team-data & botDoAgente memoization", () => {
  test("leaf data matches DougBot SVG drawer byte-for-byte", () => {
    expect(DOUG_QUADRO).toBe(DougBot.QUADRO);
    expect(DOUG_CABECA).toBe(DougBot.CABECA);
    expect(BOT_CORPOS).toEqual(DougBot.CORPOS);
    expect(BOT_TEAM).toEqual(DougBot.TIME);
    expect(mixHex("#9CFA05", "#2E3136", 0.42)).toBe(DougBot.mix("#9CFA05", "#2E3136", 0.42));
    expect(mixHex("#EC4899", "#000000", 0.55)).toBe(DougBot.mix("#EC4899", "#000000", 0.55));
  });

  test("botDoAgente caches repeated lookups and evicts cleanly past 512 entries", () => {
    const a = { name: "Ada", handle: "ada", role: "Design" };
    const first = botDoAgente(a);
    const second = botDoAgente({ ...a });
    expect(second).toBe(first);

    for (let i = 0; i < 600; i++) {
      const bot = botDoAgente({ name: `Agent ${i}`, handle: `agent-${i}`, role: "Vendas" });
      expect(bot.cor).toBeTruthy();
    }
    expect(botDoAgente(a)).toEqual(first);
  });

  test("lookDoBot inverse lookup maps eyes and accessories accurately", () => {
    const sonyLook = lookDoBot({ name: "Sony", handle: "sony" });
    expect(sonyLook.eyes).toBe("wide");
    expect(sonyLook.accessory).toBe("headphones");
    const juninLook = lookDoBot({ name: "Junin", handle: "junin" });
    expect(juninLook.eyes).toBe("dots");
    expect(juninLook.accessory).toBe("keys");
  });
});

describe("flags, SectorMark, Icon, and BootIcon caches", () => {
  test("countryFlagSvg and countryFlagUrl cache known codes and reject prototype/unknown keys", () => {
    expect(countryFlagSvg("BR")).toBe(countryFlagSvg("BR"));
    expect(countryFlagUrl("US")).toBe(countryFlagUrl("US"));
    expect(countryFlagUrl("BR")).toStartWith("data:image/svg+xml,");
    expect(countryFlagSvg("constructor")).toBeNull();
    expect(countryFlagSvg("__proto__")).toBeNull();
    expect(countryFlagUrl("toString")).toBeNull();
    expect(countryFlagUrl("ZZ")).toBeNull();
  });

  test("SectorMark renders cached SVG data URL", () => {
    const group = { color: "#3B82F6", icon: "briefcase" };
    const first = render(<SectorMark group={group} size={20} />);
    const second = render(<SectorMark group={group} size={20} />);
    const img1 = first.container.querySelector("img");
    const img2 = second.container.querySelector("img");
    expect(img1?.getAttribute("src")).toStartWith("data:image/svg+xml");
    expect(img1?.getAttribute("src")).toBe(img2?.getAttribute("src"));
  });

  test("Icon and BootIcon render valid SVG paths from cached shape elements", () => {
    const { container: c1 } = render(<Icon name="check" size={16} />);
    const { container: c2 } = render(<Icon name="check" size={20} />);
    const { container: c3 } = render(<BootIcon name="send" size={16} />);
    expect(c1.querySelector("svg path")).not.toBeNull();
    expect(c2.querySelector("svg path")).not.toBeNull();
    expect(c3.querySelector("svg path")).not.toBeNull();
  });
});

describe("emoji-data lazy index and O(N) search", () => {
  test("EMOJIS proxy exposes array semantics and searchEmoji ranks prefix matches first", () => {
    expect(EMOJIS.length).toBeGreaterThan(100);
    expect(EMOJIS[0]?.emoji).toBeTruthy();
    expect(emojiEntry("😀")?.name).toBeTruthy();

    const hits = searchEmoji("heart");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.name.toLowerCase().startsWith("heart")).toBe(true);
    expect(searchEmoji("").length).toBe(0);
  });
});

describe("impact-review & creative-review Set-backed selection", () => {
  test("handles large selection sets accurately", () => {
    const count = 300;
    const rows = Array.from({ length: count }, (_, i) => ({
      id: `item${i}`,
      title: `Item ${i}`,
      status: i % 3 === 0 ? ("sent" as const) : ("file" as const),
      ref: {},
      from: "100",
      to: "120",
    }));
    const selected = rows.filter((_, i) => i % 2 === 0).map((r) => r.id);
    const impact = viewImpactPart(
      {
        type: "impact_review",
        name: "pick",
        subject: "Price",
        from: "100",
        to: "120",
        items: rows,
        kept: [],
      },
      "k1",
      { pick: selected },
    );
    expect(impact.kind).toBe("impact_review");
    if (impact.kind === "impact_review") {
      expect(impact.items.length).toBe(count);
      expect(impact.items.filter((i) => i.selected).length).toBe(count / 2);
      expect(impact.corrections).toBe(impact.items.filter((i) => i.selected && i.status === "sent").length);
    }

    const creative = viewCreativePart(
      {
        type: "comment_proof",
        name: "proof",
        items: rows.map((r) => ({
          id: r.id,
          quote: r.title,
          source: "Instagram",
          benefit: "clarity",
          argument: "real customer voice",
        })),
      },
      "k2",
      { proof: selected },
    );
    expect(creative.kind).toBe("comment_proof");
    if (creative.kind === "comment_proof") {
      expect(creative.items.filter((c) => c.selected).length).toBe(count / 2);
    }
  });
});

describe("DougScenes shared IntersectionObserver", () => {
  test("multiple mounted scenes share one IntersectionObserver and disconnect cleanly on unmount", () => {
    let created = 0;
    let disconnected = 0;
    let observed = 0;
    let unobserved = 0;
    const OriginalIO = globalThis.IntersectionObserver;

    class MockIO {
      constructor(_cb: IntersectionObserverCallback) {
        created++;
      }
      observe() {
        observed++;
      }
      unobserve() {
        unobserved++;
      }
      disconnect() {
        disconnected++;
      }
      takeRecords() {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "";
      readonly thresholds: readonly number[] = [];
    }

    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
    try {
      const { unmount } = render(
        <div>
          <DougApprove decided="waiting" />
          <DougApprove decided="approved" />
          <DougNap />
          <DougNap />
          <DougWalker />
          <DougWalker />
        </div>,
      );
      expect(created).toBe(1);
      expect(observed).toBe(6);
      unmount();
      expect(unobserved).toBe(6);
      expect(disconnected).toBe(1);
    } finally {
      globalThis.IntersectionObserver = OriginalIO;
    }
  });
});
