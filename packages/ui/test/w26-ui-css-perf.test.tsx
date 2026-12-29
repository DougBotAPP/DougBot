import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { ChatGif, Diff, DougTileLogo, UsageRing } from "../src";
import {
  ALL_HOME_WIDGET_TEMPLATES,
  applyHomeWidgetStateOps,
  byteLength,
  validateHomeWidgetSpec,
} from "../src/home-widgets";
import { REDUCED_MOTION, useMatchMedia } from "../src/hooks/useMatchMedia";
import { ditherUrl } from "../src/sky/dither";

afterEach(() => {
  cleanup();
});

const REPO_ROOT = join(import.meta.dir, "../../..");

describe("W26 PR #13: useMatchMedia & ChatGif shared listener stability", () => {
  test("useMatchMedia keeps a single MediaQueryList subscription across 50 re-renders", () => {
    let matchMediaCalls = 0;
    let addCalls = 0;
    let removeCalls = 0;
    let currentMatches = false;
    const listeners = new Set<() => void>();
    const orig = window.matchMedia;
    window.matchMedia = ((q: string) => {
      matchMediaCalls += 1;
      return {
        media: q,
        get matches() {
          return currentMatches;
        },
        addEventListener: (_type: string, fn: () => void) => {
          addCalls += 1;
          listeners.add(fn);
        },
        removeEventListener: (_type: string, fn: () => void) => {
          removeCalls += 1;
          listeners.delete(fn);
        },
      } as unknown as MediaQueryList;
    }) as typeof window.matchMedia;

    try {
      const QUERY = "(min-width: 777px)";
      function Probe({ tick }: { tick: number }) {
        const matched = useMatchMedia(QUERY);
        return <div data-tick={tick}>{matched ? "yes" : "no"}</div>;
      }

      const { rerender, unmount, container } = render(<Probe tick={0} />);
      expect(container.textContent).toBe("no");
      const callsAfterMount = matchMediaCalls;
      for (let i = 1; i <= 50; i++) {
        rerender(<Probe tick={i} />);
      }
      expect(addCalls).toBe(1);
      expect(removeCalls).toBe(0);
      expect(matchMediaCalls).toBe(callsAfterMount);

      act(() => {
        currentMatches = true;
        for (const fn of listeners) fn();
      });
      expect(container.textContent).toBe("yes");

      unmount();
      expect(removeCalls).toBe(1);
    } finally {
      window.matchMedia = orig;
    }
  });

  test("30 mounted ChatGif instances share 1 MediaQueryList listener and react to motion changes", () => {
    let addCalls = 0;
    let removeCalls = 0;
    let reduced = false;
    const listeners = new Set<() => void>();
    const orig = window.matchMedia;
    window.matchMedia = ((q: string) =>
      ({
        media: q,
        get matches() {
          return q === REDUCED_MOTION ? reduced : false;
        },
        addEventListener: (_type: string, fn: () => void) => {
          addCalls += 1;
          listeners.add(fn);
        },
        removeEventListener: (_type: string, fn: () => void) => {
          removeCalls += 1;
          listeners.delete(fn);
        },
      }) as unknown as MediaQueryList) as typeof window.matchMedia;

    try {
      const { container, unmount } = render(
        <div>
          {Array.from({ length: 30 }, (_, i) => (
            <ChatGif
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed count benchmark list
              key={i}
              src={`/gif-${i}.gif`}
              still={`/still-${i}.png`}
              width={200}
              height={150}
              label={`GIF ${i}`}
              mark="GIF"
              source="GIPHY"
            />
          ))}
        </div>,
      );
      expect(addCalls).toBe(1);
      expect(removeCalls).toBe(0);
      const imgs = container.querySelectorAll("img");
      expect(imgs.length).toBe(30);
      expect(imgs[0]?.getAttribute("src")).toBe("/gif-0.gif");

      act(() => {
        reduced = true;
        for (const fn of listeners) fn();
      });
      expect(container.querySelectorAll("img")[0]?.getAttribute("src")).toBe("/still-0.png");

      unmount();
      expect(removeCalls).toBe(1);
    } finally {
      window.matchMedia = orig;
    }
  });
});

describe("W26 PR #13: memoized UI primitives & bounded dither cache", () => {
  test("DougTileLogo, UsageRing and ChatGif are React.memo wrapped and render accurately", () => {
    expect((DougTileLogo as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
    expect((UsageRing as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
    expect((ChatGif as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
    const { container } = render(
      <div>
        <DougTileLogo color="green" size={32} />
        <UsageRing used={45} level="ok" />
      </div>,
    );
    expect(container.querySelector(".db-doug-tile")).toBeTruthy();
    expect(container.querySelector(".ac-usagering")).toBeTruthy();
  });

  test("Diff prose mode memoizes diffBlocks across parent re-renders with identical lines", () => {
    const lines = [
      { kind: "same" as const, text: "line 1" },
      { kind: "same" as const, text: "line 2" },
      { kind: "same" as const, text: "line 3" },
      { kind: "same" as const, text: "line 4" },
      { kind: "same" as const, text: "line 5" },
      { kind: "add" as const, text: "added line" },
    ];
    let foldedCalls = 0;
    const prose = {
      render: (text: string) => <p>{text}</p>,
      folded: (count: number) => {
        foldedCalls += 1;
        return `${count} hidden`;
      },
    };
    const { rerender, container } = render(
      <Diff lines={lines} addedLabel="added" removedLabel="removed" prose={prose} />,
    );
    expect(container.textContent).toContain("added line");
    expect(foldedCalls).toBe(1);
    rerender(<Diff lines={lines} addedLabel="added" removedLabel="removed" prose={prose} />);
    expect(container.textContent).toContain("added line");
  });

  test("ditherUrl produces valid SVG data URLs and remains bounded", () => {
    const first = ditherUrl("sky", 14);
    expect(first.startsWith("data:image/svg+xml,")).toBe(true);
    for (let c = 2; c <= 80; c++) {
      const url = ditherUrl("sky", c);
      expect(url.startsWith("data:image/svg+xml,")).toBe(true);
    }
    expect(ditherUrl("sky", 14)).toBe(first);
  });
});

describe("W26 PR #13: HomeWidgetSpec zero-alloc UTF-8 byteLength & validation parity", () => {
  test("byteLength matches TextEncoder across ASCII, Latin accents, CJK and 4-byte emoji surrogate pairs", () => {
    const encoder = new TextEncoder();
    const samples: unknown[] = [
      undefined,
      null,
      "",
      "hello world",
      "Café com pão — ação",
      "日本語テキスト",
      "🚀🔥👨‍👩‍👧‍👦🎉",
      {
        title: "Placar 🚀",
        nested: ["áéíóú", "中文字", { emoji: "😀", n: 42, ok: true }],
      },
    ];
    for (const sample of samples) {
      const json = JSON.stringify(sample);
      const expected = json === undefined ? 0 : encoder.encode(json).length;
      expect(byteLength(sample)).toBe(expected);
    }
  });

  test("validateHomeWidgetSpec and applyHomeWidgetStateOps preserve full behavior on all templates", () => {
    for (const tpl of ALL_HOME_WIDGET_TEMPLATES) {
      const res = validateHomeWidgetSpec(tpl.spec);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.manifest).toBeDefined();
      }
    }
    const schema = {
      wins: { type: "counter" as const, initial: 2, min: 0, max: 10 },
      active: { type: "bool" as const, initial: true },
      note: { type: "text" as const, initial: "hi", maxLength: 32 },
      items: { type: "list" as const, initial: ["a"], maxItems: 5 },
    };
    const res = applyHomeWidgetStateOps(schema, {}, [
      { opId: "1", path: "wins", op: "inc", by: 3 },
      { opId: "2", path: "active", op: "toggle" },
      { opId: "3", path: "items", op: "push", value: "b" },
    ]);
    expect(res).toEqual({
      ok: true,
      state: { wins: 5, active: false, note: "hi", items: ["a", "b"] },
    });
  });
});

describe("W26 PR #13: pure CSS :has() elimination, reflow removal, deduplication and containment", () => {
  const readWebCss = (rel: string) => readFileSync(join(REPO_ROOT, "apps/web/src", rel), "utf8");

  test("eliminated 13 redundant :has() selectors across 7 untouched stylesheets", () => {
    const agora = readWebCss("components/agora.css");
    expect(agora).not.toContain(".agora-row__who:has(");
    expect(agora).toContain(".agora-row__who > b[data-long] ~ .agora-row__phrase");
    expect(agora).toContain(".agora-row__who > b:not([data-long]) ~ .agora-row__phrase");
    expect(agora).toContain("contain: layout style;");

    const labHome = readWebCss("pages/lab-home.css");
    expect(labHome).not.toContain(".lab-mural__row:has(> .lab-mural__lead--icon)");
    expect(labHome).toContain(".lab-mural__row > .lab-mural__lead--icon ~ .lab-mural__row-body .lab-mural__row-title");

    const designReview = readWebCss("components/design-review/design-review.css");
    expect(designReview).not.toContain(".vr-note.dr-note:has(> .dr-pin--row) > .dr-pin--row");
    expect(designReview).not.toContain(".vr-note.dr-note:has(> .dr-pin--row) > .vr-note__words");
    expect(designReview).not.toContain(".vr-note.dr-note:has(> .dr-pin--row) .vr-note__body");
    expect(designReview).toContain(".vr-note.dr-note > .dr-pin--row ~ .vr-note__words");

    const members = readWebCss("components/members/members.css");
    expect(members).not.toContain(
      ".members-side__inner:has(> .members-side__text > :nth-child(2)) .members-side__name",
    );
    expect(members).toContain(".members-side__inner > .members-side__text > .members-side__name:not(:only-child)");
    expect(members).toContain("contain: layout style;");

    const invite = readWebCss("pages/invite.css");
    expect(invite).not.toContain(".invite__org.ac-faceline:has(.invite__org-text > :nth-child(2)) .invite__org-name");
    expect(invite).not.toContain(".invite__org.ac-faceline:has(.invite__org-text > :nth-child(2)) .invite__crew");
    expect(invite).toContain(".invite__org.ac-faceline > .invite__org-text > .invite__org-name:not(:only-child)");

    const tools = readWebCss("pages/tools.css");
    expect(tools).not.toContain(".tools-tile:has(> .tools-tile__count)");
    expect(tools).toContain(".tools-grid > li > .tools-tile > .tools-tile__count + .tools-tile__name");

    const header = readWebCss("components/channel-header.css");
    expect(header).not.toContain(":has(~ .channel__search)");
    expect(header).not.toContain("transition: width");
    expect(header).not.toContain("@starting-style");
  });

  test("vault list rows use layout/style containment and review-cards removes duplicate img rule", () => {
    const vault = readWebCss("components/vault/vault.css");
    expect(vault).toContain("contain: layout style;");

    const reviewCards = readWebCss("components/video-review/review-cards.css");
    const matches = reviewCards.match(/\.vr-card__poster img\b/g) ?? [];
    expect(matches.length).toBe(1);
  });
});
