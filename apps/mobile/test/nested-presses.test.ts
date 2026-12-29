import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { spokenActions } from "../src/ui/a11y";

/**
 * A press area that holds other controls must not swallow them (`src/ui/a11y.ts`). A view iOS and Android read as one
 * element merges every word and control inside it: VoiceOver could not pick one file in a chat message, its double tap
 * landing in the row's middle (the iPhone QA of 6 December 2026). Each press area that holds another press either
 * steps aside (`accessible={false}`), offers what it holds as its actions (`spokenActions`), or hides what it holds
 * because it does the same thing itself (`SPOKEN_ELSEWHERE`).
 */

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".tsx") ? [path] : [];
  });

const PRESS_AREA = /<(Pressable|PressScale|TouchableOpacity|TouchableHighlight|TouchableWithoutFeedback)\b/g;
/** What inside a press area is a control of its own. */
const INNER_PRESS =
  /<(Pressable|PressScale|TouchableOpacity|TouchableHighlight|Button|IconButton|Switch|TextInput)\b|\sonPress=\{/;

/** The index of an opening tag's `>`, read outside every brace. */
function tagEnd(source: string, from: number) {
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const c = source[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0 && source[i - 1] !== "=") return i;
  }
  return -1;
}

/** The element opened at `at` (its tag's name `name`): its whole text, to its own closing tag. */
function element(source: string, at: number, name: string) {
  const open = tagEnd(source, at + name.length + 1);
  if (source[open - 1] === "/") return { tag: source.slice(at, open + 1), body: "" };
  const re = new RegExp(`<${name}\\b|</${name}>`, "g");
  re.lastIndex = open + 1;
  let depth = 1;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (m[0].startsWith("</")) {
      if (--depth === 0) return { tag: source.slice(at, open + 1), body: source.slice(open + 1, m.index) };
    } else if (source[tagEnd(source, m.index + m[0].length) - 1] !== "/") depth++;
  }
  return { tag: source.slice(at, open + 1), body: source.slice(open + 1) };
}

/** The body without the elements a screen reader is told to skip (`{...SPOKEN_ELSEWHERE}`). */
function withoutHidden(body: string) {
  let out = body;
  for (;;) {
    const hidden = /\{\.\.\.SPOKEN_ELSEWHERE\}/.exec(out);
    if (!hidden) return out;
    const start = out.lastIndexOf("<", hidden.index);
    const name = /^<([A-Za-z.]+)/.exec(out.slice(start))?.[1] ?? "";
    const { tag, body: inner } = element(out, start, name);
    const end = start + tag.length + (inner ? inner.length + name.length + 3 : 0);
    out = out.slice(0, start) + out.slice(end);
  }
}

/** Every press area of the app that swallows a control inside it, as `file:line`. */
export function swallowingPresses(sources: { path: string; text: string }[]) {
  const out: string[] = [];
  for (const { path, text } of sources)
    for (const m of text.matchAll(PRESS_AREA)) {
      const name = m[1] as string;
      const { tag, body } = element(text, m.index, name);
      if (/accessible=\{false\}|spokenActions\(|accessibilityActions/.test(tag)) continue;
      if (/\{\.\.\.SPOKEN_ELSEWHERE\}/.test(tag)) continue;
      if (INNER_PRESS.test(withoutHidden(body))) out.push(`${path}:${text.slice(0, m.index).split("\n").length}`);
    }
  return out;
}

describe("a press area that holds other controls", () => {
  test("never swallows them, anywhere in the app", () => {
    const sources = files(join(ROOT, "src")).map((path) => ({
      path: relative(ROOT, path),
      text: readFileSync(path, "utf8"),
    }));
    expect(swallowingPresses(sources)).toEqual([]);
  });

  test("the check finds one and lets each way out through", () => {
    const row = (attrs: string, inner: string) => ({
      path: "x.tsx",
      text: `<Pressable onPress={go}${attrs}>\n<Text>hi</Text>\n${inner}\n</Pressable>`,
    });
    const button = `<Button label="x" onPress={more} />`;
    expect(swallowingPresses([row("", button)])).toEqual(["x.tsx:1"]);
    expect(swallowingPresses([row(" accessible={false}", button)])).toEqual([]);
    expect(swallowingPresses([row(" {...spokenActions([a])}", button)])).toEqual([]);
    expect(swallowingPresses([row("", `<View {...SPOKEN_ELSEWHERE}>${button}</View>`)])).toEqual([]);
    expect(swallowingPresses([row("", "<Text>only words</Text>")])).toEqual([]);
  });
});

describe("a chat message with files", () => {
  const rowSource = read("src/features/chat/MessageRow.tsx");

  test("its row steps aside, so each file and its words are elements of their own", () => {
    // Both rows (mine on the right, anyone else's) are press areas around MessageFiles, cards and links: components
    // the source check above can't look into, so they are held here by name.
    const rows = [...rowSource.matchAll(/<Pressable\b/g)]
      .map((m) => element(rowSource, m.index, "Pressable"))
      .filter(({ tag }) => /onLongPress=\{press\}/.test(tag));
    expect(rows.length).toBe(2);
    for (const { tag, body } of rows) {
      expect(tag).toContain("accessible={false}");
      expect(body).toContain("<MessageFiles");
    }
  });

  test("its words carry the message's menu as an action, on iOS too", () => {
    expect(rowSource).toMatch(/MessageSpokenContext\.Provider value=\{spoken\}/);
    expect(rowSource).toMatch(/name: "longpress"/);
    // Where the hold is the system's menu (iOS) the row gets no `onLongPress`: the app's sheet stands in for a reader.
    expect(read("src/features/chat/ChatScreen.tsx")).toMatch(/onActions=\{sheetMenu\}/);
    const text = read("src/features/chat/MessageText.tsx");
    expect(text).toMatch(/useContext\(MessageSpokenContext\)/);
    // Every block of plain words gets it: paragraphs, headings, list items, quotes and a stray answer line.
    expect(text.match(/\{\.\.\.(said|plain)\}/g)?.length).toBe(5);
  });

  test("each file tile is a button with its name, kind and size, its own tap and hold", () => {
    const tile = read("src/features/files/AttachmentTile.tsx");
    const presses = [...tile.matchAll(/<Pressable\b/g)].map((m) => element(tile, m.index, "Pressable").tag);
    expect(presses.length).toBe(2);
    for (const tag of presses) {
      expect(tag).toMatch(/onPress=\{open\}/);
      expect(tag).toMatch(/\{\.\.\.hold\}/);
      expect(tag).toMatch(/accessibilityRole=/);
      expect(tag).toContain(["accessibilityLabel={`$", "{name}, $", "{meta}`}"].join(""));
      expect(tag).not.toContain("accessible={false}");
    }
    expect(tile).toMatch(/spokenActions\(\[more \? \{ name: "longpress"/);
  });
});

test("4066efa9f3 a file remains reachable inside a row and each announced action invokes only its handler", () => {
  forAll(
    tuple(int(1, 6), pick(["Pressable", "TouchableOpacity", "PressScale"]), array(bool, { min: 1, max: 5 })),
    ([count, press, enabled]) => {
      const files = Array.from({ length: count }, (_, i) => `<Pressable onPress={() => open(${i})} />`).join("\n");
      const row = (attrs: string) => [{ path: "row.tsx", text: `<${press} ${attrs}><View>${files}</View></${press}>` }];
      expect(swallowingPresses(row(""))).toEqual(["row.tsx:1"]);
      expect(swallowingPresses(row("accessible={false}"))).toEqual([]);
      const calls: number[] = [];
      const actions = enabled.map(
        (on, i) =>
          on && {
            name: i === 0 ? "activate" : `file-${i}`,
            label: `read ${i}`,
            run: () => {
              calls.push(i);
            },
          },
      );
      const props = spokenActions(actions);
      const exposed = actions.flatMap((a) => (a ? [{ name: a.name, label: a.label }] : []));
      expect(props.accessibilityActions ?? []).toEqual(exposed);
      const fire = props.onAccessibilityAction;
      if (fire)
        for (const { name } of [...exposed, { name: "unknown" }]) {
          fire({ nativeEvent: { actionName: name } } as Parameters<typeof fire>[0]);
        }
      expect(calls).toEqual(enabled.flatMap((on, i) => (on ? [i] : [])));
    },
  );
});
