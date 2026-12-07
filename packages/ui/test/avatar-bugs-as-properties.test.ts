import { describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { addLiveAgent, liveAgentCount } from "../src/agent/live";
import { isStrayDirective, parseAnswerDirective, shownWhileWriting, withoutStrayDirectives } from "../src/answer/cards";
import { type BotTier, createBotBudget } from "../src/brand/bot-budget";
import { codeAndBoldParts } from "../src/code-words-parts";
import { internalIds, parseMarkdown, plainInline, plainLine } from "../src/markdown";
import { array, bool, forAll, type Gen, int, map, oneOf, pick, record, string, tuple } from "../testing/property";

// Past fixes of the design system's Markdown parser, answer lines and live avatars, each turned into the property its
// bug broke. Every property runs RUNS inputs from the kit's default seed (`PROPERTY_SEED` replays a failure) and is
// named after the commit that fixed it.

const RUNS = 200;
const holds = <T>(g: Gen<T>, prop: (value: T) => unknown) => expect(forAll(g, prop, { runs: RUNS })).toBe(RUNS);

const words = (min = 1, max = 6) =>
  map(array(pick(["Tudo", "pronto", "foi", "feito", "hoje", "ok"]), { min, max }), (w) => w.join(" "));

/** The lines outside fenced code, as `parseMarkdown` and the answer lines read the fences. */
const outsideFences = (text: string) => {
  const out: string[] = [];
  let fence = false;
  for (const line of text.split("\n")) {
    if (fence) fence = !/^\s*```\s*$/.test(line);
    else if (/^\s*```[^`]*$/.test(line)) fence = true;
    else out.push(line);
  }
  return out;
};

describe("the Markdown parser", () => {
  const SHAPES = [
    "```",
    "````",
    "```foo```",
    "```ts title=a.ts",
    "\t```",
    "# h",
    "#",
    "###### x",
    "> q",
    ">",
    "- a",
    "* b",
    "+ c",
    "1. b",
    "2) c",
    "144. c",
    "  indented",
    "| a | b |",
    "|---|---|",
    "|",
    "<details>",
    "<summary>s</summary>",
    "<details><summary>t</summary>",
    "</details>",
    "---",
    "***",
    "",
    " ",
    "text",
    "![[x.png]]",
    "::card[w1]",
    "::block[x]",
    " # x",
  ];

  test("0e110f388e: a line that looked like a block's start but opened none hung the parser", () => {
    // Before the fix such a line ("```foo```", "````") was neither a block nor joined a paragraph: `i` never moved.
    holds(
      tuple(array(pick(SHAPES), { max: 25 }), record({ breaks: bool, details: bool, answers: bool })),
      ([lines, opts]) => {
        const source = lines.join("\n");
        const read = opts.answers ? withoutStrayDirectives(source) : source;
        const count = read.split("\n").length;
        let last = 0;
        for (const b of parseMarkdown(source, { ...opts, ranges: true })) {
          const [start, end] = b.range;
          expect(end).toBeGreaterThan(start);
          expect(start).toBeGreaterThanOrEqual(last);
          expect(end).toBeLessThanOrEqual(count);
          last = end;
        }
      },
    );
  });

  test("0e110f388e: a fence with an info string after its language wasn't a code block", () => {
    // Before the fix "```ts title=a.ts" didn't open a fence, and its body showed as prose.
    const body = array(string({ min: 1, max: 10, alphabet: "abc ()=;" }), { max: 5 });
    holds(tuple(pick(["ts title=a.ts", "c#", "ts:src/a.ts", "py {linenos}", "js", ""]), body), ([info, lines]) => {
      const lang = info.match(/^[\w+#.-]*/)?.[0] ?? "";
      expect(parseMarkdown([`\`\`\`${info}`, ...lines, "```"].join("\n"))).toEqual([
        { type: "code", lang, text: lines.join("\n") },
      ]);
    });
  });

  test('e6d7186f39: a reply that opened with a big number ("144. Tudo pronto.") became the 144th item of a list', () => {
    // Before the fix any "N. words" line was a list, drawn with its number outside the bubble.
    holds(tuple(int(100, 99_999), words()), ([n, said]) => {
      const line = `${n}. ${said}`;
      expect(parseMarkdown(line)).toEqual([{ type: "paragraph", text: line }]);
      expect(parseMarkdown(`${n % 100}. ${said}`)[0]?.type).toBe("list");
    });
  });
});

describe("plain text of a message", () => {
  const hex = (n: number) => map(array(int(0, 15), { min: n, max: n }), (ds) => ds.map((d) => d.toString(16)).join(""));
  const uuid = map(tuple(hex(8), hex(4), hex(4), hex(4), hex(12)), (parts) => parts.join("-"));
  type Piece = { kind: "addr" | "marked" | "bare" | "word"; text: string; id?: string };
  const piece = oneOf<Piece>(
    map(tuple(pick(["exemplo.com/x/", "?id=", "&ref=", "#", "a.", "+", "@", "~", "-", "/"]), uuid), ([at, id]) => ({
      kind: "addr",
      text: `${at}${id}`,
      id,
    })),
    map(tuple(pick(["artifact ", "artefato: ", "id=", "artifact_id: ", "artifact id "]), uuid), ([mark, id]) => ({
      kind: "marked",
      text: `${mark}${id}`,
      id,
    })),
    map(uuid, (id) => ({ kind: "bare", text: id, id })),
    map(pick(["veja", "o", "print", "(ok)", "pedido", "e"]), (w) => ({ kind: "word", text: w })),
  );

  test("539859c570: an id inside an address was taken for one of ours, and marked ids showed in plain text", () => {
    // Before the fix `exemplo.com/x/0193…` and `?id=0193…` were ids (their pill broke the link), and an agent's
    // "artifact 0193…" stayed in previews.
    holds(array(piece, { max: 10 }), (pieces) => {
      const text = pieces.map((p) => p.text).join(" ");
      const ours = pieces.filter((p) => p.kind === "marked" || p.kind === "bare");
      const found = internalIds(text);
      expect(found.map((f) => f.id)).toEqual(ours.map((p) => p.id as string));
      expect(found.map((f) => f.marked)).toEqual(ours.map((p) => p.kind === "marked"));
      const plain = plainInline(text);
      for (const p of pieces) {
        if (p.kind === "marked") expect(plain.includes(p.id as string)).toBe(false);
        if (p.kind === "bare" || p.kind === "addr") expect(plain.includes(p.id as string)).toBe(true);
      }
    });
  });

  const rebuild = (parts: { text: string; mark?: "code" | "bold" }[]) =>
    parts.map((p) => (p.mark === "code" ? `\`${p.text}\`` : p.mark === "bold" ? `**${p.text}**` : p.text)).join("");
  const line = map(array(pick(["a", "b c", "`x`", "**y**", "*", "`", "**", " ", "Zé"]), { max: 10 }), (p) =>
    p.join(""),
  );

  test("8cf88b77c0: a name someone typed lost its backticks or asterisks to the line's marks", () => {
    // Before the fix a name like "a*b" or "`rm`" put in a title paired its marks with the line's and showed bold or
    // code, not as typed.
    holds(line, (text) => {
      expect(rebuild(codeAndBoldParts(text))).toBe(text);
    });
    holds(tuple(line, pick(["`rm -rf`", "**Ana**", "a*b", "x`y", "Zé", "**"]), line), ([before, name, after]) => {
      const text = `${before}${name}${after}`;
      const parts = codeAndBoldParts(text, [name]);
      expect(rebuild(parts)).toBe(text);
      expect(parts.some((p) => p.text === name && p.mark === undefined)).toBe(true);
      for (const p of parts) if (p.mark) expect(p.text.includes(name)).toBe(false);
    });
  });

  test('eb8edd44d1: previews showed <details> tags, and lost a spaced ** ("2 ** 3")', () => {
    // Before the fix a collapsed block's tags stayed in the one-line preview, and every ** was dropped as a mark.
    const LINES = [
      "<details>",
      "<summary>Resumo</summary>",
      "<details><summary>Ver</summary>",
      "</details>",
      "<DETAILS>",
      "texto",
      "**negrito**",
      "- item",
      "> citação",
      "2 ** 3",
      "# Título",
      "a ~~b~~",
      "| a | b |",
      "|---|---|",
      "",
      "x **",
      "** y",
    ];
    holds(array(pick(LINES), { max: 14 }), (lines) => {
      const out = plainLine(lines.join("\n"));
      expect(out.includes("\n")).toBe(false);
      expect(/<\/?(details|summary)>/i.test(out)).toBe(false);
      expect(out).toBe(out.trim());
      expect(/\s{2}/.test(out)).toBe(false);
    });
    holds(
      tuple(string({ min: 1, max: 6, alphabet: "abc12" }), string({ min: 1, max: 6, alphabet: "xyz34" })),
      ([a, b]) => {
        expect(plainLine(`${a} ** ${b}`)).toBe(`${a} ** ${b}`);
      },
    );
  });
});

describe("answer lines", () => {
  const LINES = [
    "texto",
    "::block[01a2]",
    "::card[w1]",
    "::map[p1,p2]",
    "::images[i1]",
    "::card[]",
    "::card[zz]",
    "- ::block[x]",
    "::foo[bar]",
    "::card[w1",
    "::card",
    ":",
    "::",
    "",
    "```",
    "```ts",
    "a ::card[w1] b",
    "::card[w1] ::block[x]",
  ];
  const HALF_TYPED = /^\s*:(:([a-z][a-z0-9_-]{0,30}(\[[^\]\n]*)?)?)?$/i;

  test("e302f62785: an answer line that draws nothing (::block[id]) showed raw in the reply", () => {
    // Before the fix an agent's `::block[<id>]` or a card with no result was shown to the person as typed.
    holds(array(pick(LINES), { max: 16 }), (lines) => {
      const text = lines.join("\n");
      const out = withoutStrayDirectives(text);
      for (const l of outsideFences(out)) expect(isStrayDirective(l)).toBe(false);
      const drawn = (t: string) => outsideFences(t).filter((l) => parseAnswerDirective(l) !== null).length;
      expect(drawn(out)).toBe(drawn(text));
      expect(withoutStrayDirectives(out)).toBe(out);
    });
  });

  test("e302f62785: a reply being written showed a half-typed or stray answer line before it turned into nothing", () => {
    // Before the fix "::car" showed as text while written, and a stray line showed until the reply ended.
    holds(array(pick(LINES), { min: 1, max: 16 }), (lines) => {
      const shown = shownWhileWriting(lines.join("\n"));
      const last = shown.split("\n").at(-1) ?? "";
      expect(Boolean(HALF_TYPED.test(last) && last.trim())).toBe(false);
      expect(isStrayDirective(last)).toBe(false);
      for (const l of outsideFences(shown)) expect(isStrayDirective(l)).toBe(false);
    });
  });
});

describe("live avatars", () => {
  test("6fe09b197c: agent avatars weren't drawn (the live loop lost count of who it draws)", () => {
    // Before the fix an avatar registered before its box existed, so the loop held no agent to draw; here every
    // registration with a real box counts once until its cleanup, and a second cleanup changes nothing.
    holds(array(record({ add: bool, which: int(0, 9), again: bool }), { max: 20 }), (ops) => {
      const base = liveAgentCount();
      const running: (() => void)[] = [];
      const stopped: (() => void)[] = [];
      try {
        for (const op of ops) {
          if (op.add) {
            const box = document.createElement("div");
            const canvas = document.createElement("canvas");
            box.append(canvas);
            running.push(addLiveAgent({ canvas, box, look: () => ({ state: "idle", seed: op.which }) }));
          } else if (op.again && stopped.length) (stopped[op.which % stopped.length] as () => void)();
          else if (running.length) {
            const [stop] = running.splice(op.which % running.length, 1);
            stop?.();
            if (stop) stopped.push(stop);
          }
          expect(liveAgentCount() - base).toBe(running.length);
        }
      } finally {
        for (const stop of running) stop();
      }
      expect(liveAgentCount()).toBe(base);
    });
  });

  test("bafe41d109 (feature, no fix commit): the bots' budget redrew faces on a second pass, or moved a face in glass", () => {
    // A guard for the budget's own promise (docs/adr/doug-0083-bot-alive.md): a pass with nothing new changes no tier,
    // a face out of view keeps its last one, and a newcomer of no higher priority never takes glass from a face in it.
    const face = record({ priority: int(0, 6), visible: bool });
    const change = record({ which: int(0, 13), priority: int(0, 6), visible: bool, stop: bool });
    holds(
      record({
        glass: int(0, 4),
        alive: int(0, 8),
        faces: array(face, { max: 14 }),
        changes: array(change, { max: 10 }),
      }),
      (r) => {
        const budget = createBotBudget(() => ({ glassLimit: r.glass, aliveLimit: r.alive }));
        const told: BotTier[] = [];
        const handles = r.faces.map((f, i) =>
          budget.join(`f${i}`, { priority: f.priority, visible: f.visible, onTier: (t) => told.push(t) }),
        );
        const live = handles.map(() => true);
        const priority = r.faces.map((f) => f.priority);
        const visible = r.faces.map((f) => f.visible);
        budget.assign();
        for (const c of r.changes) {
          if (handles.length === 0) break;
          const i = c.which % handles.length;
          const h = handles[i];
          if (!h || !live[i]) continue;
          if (c.stop) {
            h.stop();
            live[i] = false;
          } else {
            h.setPriority(c.priority);
            h.setVisible(c.visible);
            priority[i] = c.priority;
            visible[i] = c.visible;
          }
        }
        budget.assign();
        const tiers = handles.map((h) => h.tier);
        told.length = 0;
        budget.assign();
        expect(told).toEqual([]);
        expect(handles.map((h) => h.tier)).toEqual(tiers);
        // Out of view: its last tier, whatever the others do.
        const hidden = handles.flatMap((h, i) => (live[i] && !visible[i] ? [[h, h.tier] as const] : []));
        expect(budget.counts().vidro).toBeLessThanOrEqual(r.glass);
        const glass = handles.flatMap((h, i) => (live[i] && visible[i] && h.tier === "vidro" ? [i] : []));
        if (glass.length === 0) return;
        const lowest = Math.min(...glass.map((i) => priority[i] as number));
        const newcomer = budget.join("new", { priority: lowest, visible: true, onTier: () => {} });
        budget.assign();
        for (const i of glass) expect(handles[i]?.tier).toBe("vidro");
        expect(newcomer.tier === "vidro").toBe(glass.length < r.glass);
        for (const [h, tier] of hidden) expect(h.tier).toBe(tier);
      },
    );
  });
});
