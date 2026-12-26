import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message } from "@dougbot/client";
import { highlightCode } from "@dougbot/client/lib/code";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { GoogleDocCards } from "@/chat/GoogleDocCards";
import { MessageBody } from "@/chat/MessageBody";
import { lastOwnRow, ownRunTop } from "@/chat/reading";
import { ChannelHeader, formatChannelList } from "@/components/ChannelHeader";
import { buildCodePages, CodeBlock } from "@/components/CodeBlock";
import { FeedbackOfferRow } from "@/components/FeedbackOffer";
import { createI18n } from "@/i18n";

afterEach(() => cleanup());

const OWN_SELECTOR = ".ac-msg--own, [data-own]";
const queryLastOwn = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(OWN_SELECTOR)].at(-1) ?? null;

describe("buildCodePages incremental caching and parity", () => {
  test("streams across page boundaries (40 & 168 lines) with bit-exact parity and page/line cache reuse", () => {
    const lines: string[] = [];
    for (let i = 0; i < 190; i++) {
      if (i === 37) lines.push("/* block comment crossing page 0 -> page 1");
      else if (i === 43) lines.push(" * end block comment in page 1 */ const after = 1;");
      else if (i === 165) lines.push("/* crossing page 1 -> page 2");
      else if (i === 171) lines.push(" * closed in page 2 */ const end = true;");
      else if (i % 5 === 0) lines.push(`const tpl${i} = \`line \${n_${i}} + 'ok'\`; // note ${i}`);
      else lines.push(`export function f${i}(x: number) { return calc(x, ${i}); }`);
    }
    const full = lines.join("\n");

    let prev = buildCodePages("", "ts", null);
    let frozenPage0Ref: ReturnType<typeof prev.lines> | null = null;
    let frozenPage1Ref: ReturnType<typeof prev.lines> | null = null;

    // Stream in 80 uneven chunks covering all page boundary transitions.
    for (let step = 1; step <= 80; step++) {
      const prefix = full.slice(0, Math.floor((step * full.length) / 80));
      const next = buildCodePages(prefix, "ts", prev);
      const flat = Array.from({ length: next.pages.length }, (_, p) => next.lines(p)).flat();
      expect(flat).toEqual(highlightCode(prefix, "ts"));

      if (next.pages.length >= 2) {
        const p0 = next.lines(0);
        if (frozenPage0Ref) expect(p0).toBe(frozenPage0Ref);
        else frozenPage0Ref = p0;
      }
      if (next.pages.length >= 3) {
        const p1 = next.lines(1);
        if (frozenPage1Ref) expect(p1).toBe(frozenPage1Ref);
        else frozenPage1Ref = p1;
      }
      prev = next;
    }
    expect(frozenPage0Ref).not.toBeNull();
    expect(frozenPage1Ref).not.toBeNull();

    // Mid-block edit before page 0 boundary invalidates comment state across page 1 cleanly.
    const editedLines = [...lines];
    editedLines[37] = "// no longer a block comment";
    const edited = editedLines.join("\n");
    const afterEdit = buildCodePages(edited, "ts", prev);
    const flatEdited = Array.from({ length: afterEdit.pages.length }, (_, p) => afterEdit.lines(p)).flat();
    expect(flatEdited).toEqual(highlightCode(edited, "ts"));
    // Unchanged lines before line 37 in page 0 still reuse exact token references.
    expect(afterEdit.lines(0)[0]).toBe(prev.lines(0)[0]);
    expect(afterEdit.lines(0)[36]).toBe(prev.lines(0)[36]);
  });

  test("CodeBlock React DOM output during streaming matches fresh render bit-for-bit", () => {
    const i18n = createI18n("pt-BR");
    const savedIO = globalThis.IntersectionObserver;
    (globalThis as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver = undefined;
    try {
      const code = [
        "/* multi-line",
        " * block comment */",
        `const s = \`template \${1 + 2}\`;`,
        ...Array.from({ length: 55 }, (_, i) => `export function fn${i}(v: number) { return run(v, ${i}); }`),
      ].join("\n");

      // Render into detached hosts so document.body stays empty.
      const streamHost = document.createElement("div");
      const freshHost = document.createElement("div");
      let setText!: (s: string) => void;
      function Harness() {
        const [text, _setText] = useState("");
        setText = _setText;
        return createElement(CodeBlock, { lang: "ts", text });
      }
      const streamRoot = createRoot(streamHost);
      act(() => streamRoot.render(createElement(I18nextProvider, { i18n }, createElement(Harness))));
      for (let i = 1; i <= 30; i++) {
        const slice = code.slice(0, Math.floor((i * code.length) / 30));
        act(() => setText(slice));
      }

      const freshRoot = createRoot(freshHost);
      act(() =>
        freshRoot.render(
          createElement(I18nextProvider, { i18n }, createElement(CodeBlock, { lang: "ts", text: code })),
        ),
      );

      expect(streamHost.querySelector("pre.code-card__code")?.innerHTML).toBe(
        freshHost.querySelector("pre.code-card__code")?.innerHTML,
      );
      act(() => {
        streamRoot.unmount();
        freshRoot.unmount();
      });
    } finally {
      globalThis.IntersectionObserver = savedIO;
    }
  });
});

describe("lastOwnRow and ownRunTop parity", () => {
  test("matches querySelectorAll('.ac-msg--own, [data-own]').at(-1) across flat, nested, and edge-case DOMs", () => {
    // 1. Empty scroller
    const empty = document.createElement("section");
    expect(lastOwnRow(empty)).toBeNull();
    expect(queryLastOwn(empty)).toBeNull();

    // 2. Root itself matches selector: never returned
    const selfMatch = document.createElement("section");
    selfMatch.className = "ac-msg--own";
    selfMatch.setAttribute("data-own", "true");
    expect(lastOwnRow(selfMatch)).toBeNull();
    expect(queryLastOwn(selfMatch)).toBeNull();

    // 3. Flat 500-message timeline with own run near end
    const flat = document.createElement("section");
    for (let i = 0; i < 500; i++) {
      const art = document.createElement("article");
      art.id = `m-${i}`;
      art.className = i === 100 || i === 496 || i === 497 ? "ac-msg ac-msg--own" : "ac-msg";
      if (i === 498) art.setAttribute("data-own", "");
      const p = document.createElement("p");
      p.textContent = `row ${i}`;
      art.appendChild(p);
      flat.appendChild(art);
    }
    expect(lastOwnRow(flat)).toBe(queryLastOwn(flat));
    expect(lastOwnRow(flat)?.id).toBe("m-498");

    // 4. Nested [data-own] inside .ac-msg--own returns inner element (document-order last)
    const nested = document.createElement("section");
    const outer = document.createElement("div");
    outer.id = "outer";
    outer.className = "ac-msg--own";
    const inner = document.createElement("span");
    inner.id = "inner";
    inner.setAttribute("data-own", "true");
    outer.appendChild(inner);
    nested.appendChild(outer);
    expect(lastOwnRow(nested)).toBe(queryLastOwn(nested));
    expect(lastOwnRow(nested)?.id).toBe("inner");

    // 5. Nested wrapper group followed by non-own sibling
    const wrapped = document.createElement("section");
    const group = document.createElement("div");
    const row = document.createElement("article");
    row.id = "wrapped-own";
    row.className = "ac-msg ac-msg--own";
    group.appendChild(row);
    const trailing = document.createElement("article");
    trailing.className = "ac-msg";
    wrapped.append(group, trailing);
    expect(lastOwnRow(wrapped)).toBe(queryLastOwn(wrapped));
    expect(lastOwnRow(wrapped)?.id).toBe("wrapped-own");

    // 6. Randomized nested trees (40 deterministic shapes)
    let seed = 0x51a7;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const buildTree = (parent: HTMLElement, depth: number) => {
      const count = 1 + Math.floor(nextRand() * 4);
      for (let i = 0; i < count; i++) {
        const el = document.createElement(depth === 0 ? "article" : "div");
        const r = nextRand();
        if (r < 0.12) el.className = "ac-msg--own";
        else if (r < 0.24) el.setAttribute("data-own", "");
        parent.appendChild(el);
        if (depth < 3 && nextRand() < 0.6) buildTree(el, depth + 1);
      }
    };
    for (let trial = 0; trial < 40; trial++) {
      const root = document.createElement("section");
      buildTree(root, 0);
      expect(lastOwnRow(root)).toBe(queryLastOwn(root));
    }
  });

  test("ownRunTop walks back to the start of a consecutive own run and returns null for zero-height rows", () => {
    const scroller = document.createElement("section");
    Object.defineProperty(scroller, "scrollTop", { value: 120, configurable: true });
    scroller.getBoundingClientRect = () => ({ top: 20 }) as DOMRect;

    const makeRow = (id: string, own: boolean, top: number, height: number) => {
      const el = document.createElement("article");
      el.id = id;
      if (own) el.className = "ac-msg ac-msg--own";
      Object.defineProperty(el, "offsetHeight", { value: height, configurable: true });
      el.getBoundingClientRect = () => ({ top }) as DOMRect;
      return el;
    };

    scroller.append(
      makeRow("other", false, 50, 40),
      makeRow("own-1", true, 100, 40),
      makeRow("own-2", true, 150, 40),
      makeRow("agent", false, 200, 40),
    );
    // Start of run is own-1: (100 - 20) + 120 = 200.
    expect(ownRunTop(scroller)).toBe(200);

    // Zero-height last own row -> null
    const hiddenScroller = document.createElement("section");
    hiddenScroller.append(makeRow("own-hidden", true, 100, 0));
    expect(ownRunTop(hiddenScroller)).toBeNull();
  });
});

describe("GoogleDocCards and FeedbackOfferRow zero-hook fast paths", () => {
  test("GoogleDocCards returns null without mounting QueryClient/context hooks when no Google Doc link exists", () => {
    // Rendering outside QueryClientProvider/I18nextProvider proves zero inner hooks run.
    for (const body of [
      "Oi equipe, tudo certo por aqui.",
      "Veja o link no código: `https://docs.google.com/document/d/1DocAbcdefghij/edit`",
      "Formulário: https://docs.google.com/forms/d/e/1FAIpQLSe/viewform",
      "Publicado: https://docs.google.com/document/d/e/2PACX-1vTest/pub",
    ]) {
      const host = document.createElement("div");
      const { container } = render(createElement(GoogleDocCards, { orgId: "org-1", body }), { container: host });
      expect(container.innerHTML).toBe("");
    }
  });

  test("FeedbackOfferRow returns null without mounting org/query/mutation hooks when no active offer exists", () => {
    const base: Message = {
      id: "m-1",
      channelId: "c-1",
      threadId: null,
      author: { type: "agent", id: "a-1" },
      body: "Resposta normal",
      mentionedAgentIds: [],
      agentRunId: "r-1",
      createdAt: "2026-10-01T10:00:00.000Z",
    };
    const cases: Message[] = [
      base,
      { ...base, author: { type: "person", id: "u-1" } },
      {
        ...base,
        meta: {
          feedbackOffer: {
            id: "fb-1",
            forUserId: "u-1",
            summary: "Bug",
            text: "Details",
            state: "dismissed",
          },
        },
      },
    ];
    // Rendering outside OrgProvider/QueryClientProvider proves zero inner hooks mount.
    for (const message of cases) {
      const host = document.createElement("div");
      const { container } = render(createElement(FeedbackOfferRow, { message }), { container: host });
      expect(container.innerHTML).toBe("");
    }
  });
});

describe("MessageBody streaming memoization with stable liveAnswers", () => {
  test("completed prefix chunks never re-render when liveAnswers is referentially stable", () => {
    const i18n = createI18n("pt-BR");
    const intro = "Olá @ada, primeiro bloco concluído.\n\n";
    const table = "| Item | Dono |\n| --- | --- |\n| API | @ada |\n| Web | @ada |\n\n";
    const tail = "Escrevendo o parágrafo final token por token até terminar.";

    let mentionCalls = 0;
    const renderMention = (handle: string, key: string) => {
      mentionCalls++;
      return createElement("span", { key }, `@${handle}`);
    };
    const stableAnswers = { runId: "r-1", cards: {} };

    const host = document.createElement("div");
    let setBody!: (s: string) => void;
    function Harness() {
      const [body, _setBody] = useState(`${intro}${table}Esc`);
      setBody = _setBody;
      return createElement(MessageBody, { body, renderMention, answers: stableAnswers, streaming: true });
    }
    const root = createRoot(host);
    act(() => root.render(createElement(I18nextProvider, { i18n }, createElement(Harness))));
    // Initial render rendered all 3 @ada mentions in intro + table.
    expect(mentionCalls).toBe(3);

    // Stream 20 tokens into the tail paragraph: completed intro + table must have ZERO mention re-renders.
    mentionCalls = 0;
    for (let i = 4; i <= tail.length; i += 3) {
      act(() => setBody(intro + table + tail.slice(0, i)));
    }
    expect(mentionCalls).toBe(0);
    expect(host.textContent).toContain("terminar");
    act(() => root.unmount());
  });
});

describe("ChannelHeader memoization and Intl.ListFormat cache", () => {
  test("ChannelHeader is wrapped in React.memo", () => {
    expect((ChannelHeader as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
  });

  test("formatChannelList caches Intl.ListFormat per locale and produces identical output", () => {
    const Orig = Intl.ListFormat;
    let constructed = 0;
    const Tracked = new Proxy(Orig, {
      construct(target, args, newTarget) {
        constructed++;
        return Reflect.construct(target, args, newTarget);
      },
    });
    (Intl as unknown as { ListFormat: typeof Intl.ListFormat }).ListFormat = Tracked;
    try {
      const a = formatChannelList("pt-BR", ["Ada", "Doug", "Você"]);
      const b = formatChannelList("pt-BR", ["Ada", "Sony"]);
      const c = formatChannelList("en-US", ["Ada", "Doug", "You"]);
      const d = formatChannelList("en-US", ["Ada", "Sony"]);
      expect(a).toBe(new Orig("pt-BR", { style: "long", type: "conjunction" }).format(["Ada", "Doug", "Você"]));
      expect(b).toBe(new Orig("pt-BR", { style: "long", type: "conjunction" }).format(["Ada", "Sony"]));
      expect(c).toBe(new Orig("en-US", { style: "long", type: "conjunction" }).format(["Ada", "Doug", "You"]));
      expect(d).toBe(new Orig("en-US", { style: "long", type: "conjunction" }).format(["Ada", "Sony"]));
      // Only 1 instantiation per distinct locale across 4 calls.
      expect(constructed).toBe(2);
    } finally {
      (Intl as unknown as { ListFormat: typeof Intl.ListFormat }).ListFormat = Orig;
    }
  });
});
