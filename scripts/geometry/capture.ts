/**
 * `bun test --preload ./scripts/geometry/capture.ts <paths>` with GEOMETRY_OUT set: while the tests run, saves every
 * distinct screen they reach as HTML, for `check.ts` to lay out in Chromium. Two screens are the same when their tags
 * and classes are, whatever their words, in the same language (the page's `lang`).
 */
import { beforeEach } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const shapeOf = (html: string) => html.replace(/>[^<]+</g, "><").replace(/\s(?!class=)[\w:-]+="[^"]*"/g, "");

/** Iterative 64-bit FNV-1a tree hash of `lang` + element tags and `class` attributes (zero `innerHTML` serialization). */
function shapeHash(lang: string, body: Element): bigint {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const feed = (c: number) => {
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ (c + 0x9e3779b9), 0x85ebca6b);
  };
  const feedStr = (s: string) => {
    for (let i = 0; i < s.length; i++) feed(s.charCodeAt(i));
  };
  feedStr(lang);
  feed(0x1e);
  let cur: Element | null = body.firstElementChild;
  while (cur) {
    feed(0x01);
    feedStr(cur.tagName);
    const cls = cur.getAttribute("class");
    if (cls !== null) {
      feed(0x02);
      feedStr(cls);
    } else {
      feed(0x03);
    }
    if (cur.firstElementChild) {
      cur = cur.firstElementChild;
      continue;
    }
    while (cur) {
      feed(0x04);
      if (cur.nextElementSibling) {
        cur = cur.nextElementSibling;
        break;
      }
      cur = cur.parentElement;
      if (cur === body) cur = null;
    }
  }
  return (BigInt(h1 >>> 0) << 32n) | BigInt(h2 >>> 0);
}

function hasStructuralMutation(records: MutationRecord[]): boolean {
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r) continue;
    if (r.type === "attributes") return true;
    const added = r.addedNodes;
    for (let j = 0; j < added.length; j++) if (added[j]?.nodeType === 1) return true;
    const removed = r.removedNodes;
    for (let j = 0; j < removed.length; j++) if (removed[j]?.nodeType === 1) return true;
  }
  return false;
}

const OUT = process.env.GEOMETRY_OUT;

if (OUT) {
  mkdirSync(OUT, { recursive: true });
  const seen = new Set<string>();
  const seenShapes = new Set<bigint>();
  let lastTooShort = false;

  const text = (el: Element | null | undefined) => (el?.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
  const screenName = () => {
    const dialogs = document.querySelectorAll('[role="dialog"],[role="alertdialog"]');
    const dialog = dialogs[dialogs.length - 1];
    if (dialog)
      return `dialog: ${text(dialog.querySelector("h1,h2,.ac-dialog__title")) || dialog.getAttribute("aria-label") || "untitled"}`;
    return text(document.querySelector("h1")) || text(document.querySelector(".ac-page-header__title")) || "component";
  };

  const snapshot = (records?: MutationRecord[]) => {
    try {
      const bodyEl = document.body;
      if (!bodyEl) return;
      if (records && !lastTooShort && !hasStructuralMutation(records)) return;
      if (!bodyEl.firstElementChild && !bodyEl.textContent) {
        lastTooShort = true;
        return;
      }
      // A screen in another language is another screen: its longer words are what the check measures there.
      const lang = document.documentElement.lang;
      const shapeKey = shapeHash(lang, bodyEl);
      if (seenShapes.has(shapeKey)) return;
      const html = bodyEl.innerHTML;
      if (!html || html.length < 200) {
        lastTooShort = true;
        return;
      }
      lastTooShort = false;
      seenShapes.add(shapeKey);
      const id = Bun.hash(lang + shapeOf(html)).toString(36);
      if (seen.has(id)) return;
      seen.add(id);
      const file = `${OUT}/${id}.html`;
      if (existsSync(file)) return;
      const body = html.replace(/<script[\s\S]*?<\/script>/g, "");
      writeFileSync(file, `<!--${JSON.stringify({ screen: screenName() })}-->\n${body}`);
    } catch {
      // A screen that can't be read is one state fewer, never a failed test.
    }
  };

  // A change that only rewrites words (another language) moves no element: a test saves that screen itself.
  (globalThis as { geometrySnapshot?: () => void }).geometrySnapshot = () => snapshot();

  // The state a test ends on is the one it asserted: taken as its root unmounts, whatever the time since the last one.
  const client = createRequire(new URL("../../packages/ui/package.json", import.meta.url))("react-dom/client");
  const createRoot = client.createRoot;
  client.createRoot = (...args: unknown[]) => {
    const root = createRoot(...args);
    const unmount = root.unmount.bind(root);
    root.unmount = () => {
      snapshot();
      unmount();
    };
    return root;
  };

  let watched: Element | null = null;
  beforeEach(() => {
    if (typeof document === "undefined" || !document.body || watched === document.body) return;
    watched = document.body;
    new MutationObserver((records) => snapshot(records)).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "hidden", "data-state"],
    });
  });
}
