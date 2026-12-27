import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { reviewWords } from "@dougbot/client";
import {
  addShape,
  arrangeShapes,
  deleteShapes,
  frameAt,
  initCanvas,
  moveShapes,
  readShapes,
  updateShape,
} from "@dougbot/live/canvas";
import { act, cleanup, render } from "@testing-library/react";
import type { TFunction } from "i18next";
import { useRef } from "react";
import * as Y from "yjs";
import { selectedPassages } from "../src/chat/passages";
import { clipPayload, copyShapes, pasteClip, readClip } from "../src/components/live/canvas/clipboard";
import { CanvasShapes } from "../src/components/live/canvas/store";
import { marketplaceCardTitle, marketplaceTitle } from "../src/components/marketplace/title";
import { marketplaceWords } from "../src/components/marketplace/words";
import { reviewTitle } from "../src/components/video-review/title";
import { buildDirectory } from "../src/hooks/useDirectory";
import {
  dateTimeFormat,
  displayNames,
  formatDateTime,
  formatNumber,
  listFormat,
  numberFormat,
  relativeTimeFormat,
} from "../src/lib/intl";
import { fmtBytes, importVault, readVault, type VaultFile } from "../src/lib/obsidian";
import { useKeepWithNext } from "../src/lib/scroll-edges";
import { RATE, wavBase64 } from "../src/meetings/capture-cut";

afterEach(() => cleanup());

const LOCAL = "local";

function makeVaultFile(path: string, content: string): VaultFile {
  const bytes = new TextEncoder().encode(content);
  return {
    path,
    size: bytes.byteLength,
    text: async () => content,
    blob: async () => new Blob([bytes]),
  };
}

describe("obsidian vault indexing and bounded uploads", () => {
  test("readVault resolves attachments by lowercase basename with first-match precedence", async () => {
    const files: VaultFile[] = [
      makeVaultFile("Vault/Notes/One.md", "See ![[Diagram.PNG]] and [[Photo.jpg]] and [[MissingNote]]"),
      makeVaultFile("Vault/Assets/diagram.png", "first-image-bytes"),
      makeVaultFile("Vault/Archive/diagram.png", "second-image-bytes-longer"),
      makeVaultFile("Vault/Media/photo.jpg", "photo-bytes"),
    ];
    const report = await readVault(files);
    expect(report.broken).toEqual(["MissingNote"]);
    expect(report.embeddedCount).toBe(1);
    expect(report.embeddedBytes).toBe("first-image-bytes".length);
  });

  test("importVault uploads embedded attachments with bounded concurrency <= 6 and tolerates failures", async () => {
    const files: VaultFile[] = [];
    const embeds: string[] = [];
    for (let i = 0; i < 14; i++) {
      embeds.push(`![[img-${i}.png]]`);
      files.push(makeVaultFile(`Vault/assets/img-${i}.png`, `img-data-${i}`));
    }
    files.push(makeVaultFile("Vault/Index.md", embeds.join("\n")));
    const report = await readVault(files);

    let inFlight = 0;
    let peak = 0;
    const uploadedNames: string[] = [];
    const fakeApi = {
      artifacts: {
        upload: async (_orgId: string, file: File) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 8));
          inFlight--;
          if (file.name === "img-3.png") throw new Error("transient upload failure");
          uploadedNames.push(file.name);
          return { id: `art-${file.name}` };
        },
      },
      wiki: {
        import: async (_orgId: string, payload: { notes: { title: string }[] }) => ({
          created: payload.notes.map((n, idx) => ({ id: `p-${idx}`, title: n.title })),
          skipped: [],
          failed: [],
        }),
      },
    } as never;

    const result = await importVault(fakeApi, "org-1", report, {
      folders: new Set([""]),
      into: "",
      onConflict: "keep_both",
    });

    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
    expect(result.uploaded).toBe(13);
    expect(uploadedNames).toHaveLength(13);
  });

  test("fmtBytes matches Intl.NumberFormat output", () => {
    expect(fmtBytes(512, "en-US")).toBe("512 B");
    expect(fmtBytes(2048, "en-US")).toBe("2 KB");
    expect(fmtBytes(2.5 * 1_048_576, "pt-BR")).toBe(
      `${new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 }).format(2.5)} MB`,
    );
  });
});

describe("canvas clipboard and CanvasShapes incremental snapshots", () => {
  test("pasteClip parents shapes identically to frameAt for nested and overlapping frames", () => {
    const doc = new Y.Doc();
    initCanvas(doc, LOCAL);
    const outer = addShape(doc, { type: "frame", x: 0, y: 0, w: 800, h: 600, name: "Outer" }, LOCAL);
    const inner = addShape(doc, { type: "frame", x: 50, y: 50, w: 300, h: 300, parent: outer, name: "Inner" }, LOCAL);
    const topSibling = addShape(
      doc,
      { type: "frame", x: 200, y: 50, w: 300, h: 300, parent: outer, name: "Top" },
      LOCAL,
    );
    const note = addShape(doc, { type: "note", x: 0, y: 0, w: 40, h: 40, text: "hi" }, LOCAL);
    const clip = copyShapes(doc, "f1", [note]);
    if (!clip) throw new Error("expected clip");

    // Inside nested inner only -> inner
    const [p1] = pasteClip(doc, clip, 80, 80, LOCAL);
    // Inside overlap of inner and topSibling (same depth 1, topSibling is later in drawing order) -> topSibling
    const [p2] = pasteClip(doc, clip, 230, 80, LOCAL);
    // Inside outer only -> outer
    const [p3] = pasteClip(doc, clip, 600, 400, LOCAL);
    // Outside all frames -> undefined
    const [p4] = pasteClip(doc, clip, 1200, 1200, LOCAL);

    const byId = new Map(readShapes(doc).map((s) => [s.id, s]));
    if (!p1 || !p2 || !p3 || !p4) throw new Error("expected pasted ids");
    expect(byId.get(p1)?.parent).toBe(inner);
    expect(byId.get(p1)?.parent).toBe(frameAt(doc, 100, 100) ?? undefined);
    expect(byId.get(p2)?.parent).toBe(topSibling);
    expect(byId.get(p2)?.parent).toBe(frameAt(doc, 250, 100) ?? undefined);
    expect(byId.get(p3)?.parent).toBe(outer);
    expect(byId.get(p3)?.parent).toBe(frameAt(doc, 620, 420) ?? undefined);
    expect(byId.get(p4)?.parent).toBeUndefined();
  });

  test("clipPayload and readClip round-trip large unicode clips", () => {
    const doc = new Y.Doc();
    initCanvas(doc, LOCAL);
    const ids: string[] = [];
    doc.transact(() => {
      for (let i = 0; i < 160; i++) {
        ids.push(
          addShape(
            doc,
            { type: "note", x: i * 10, y: 0, w: 200, h: 100, text: `Ação café 🚀 ${"x".repeat(260)} #${i}` },
            LOCAL,
          ),
        );
      }
    }, LOCAL);
    const clip = copyShapes(doc, "file-large", ids);
    if (!clip) throw new Error("expected clip");
    const payload = clipPayload(clip);
    expect(payload.json.length).toBeGreaterThan(40_000);
    expect(readClip({ html: payload.html })).toEqual(clip);
    expect(readClip({ json: payload.json })).toEqual(clip);
  });

  test("CanvasShapes preserves snapshot immutability on geometry updates and re-sorts on stack changes", () => {
    const doc = new Y.Doc();
    initCanvas(doc, LOCAL);
    const frame = addShape(doc, { type: "frame", x: 0, y: 0, w: 500, h: 500, name: "F" }, LOCAL);
    const a = addShape(doc, { type: "note", x: 10, y: 10, w: 100, h: 100, text: "A" }, LOCAL);
    const b = addShape(doc, { type: "note", x: 200, y: 10, w: 100, h: 100, text: "B" }, LOCAL);

    const store = new CanvasShapes(doc);
    store.attach();
    const s0 = store.now();
    expect(s0.list.map((x) => x.id)).toEqual([frame, a, b]);

    // Move without changing z-order (fast path): old snapshot must remain immutable.
    moveShapes(doc, [a], 65, 80, LOCAL);
    const s1 = store.now();
    expect(s0.byId.get(a)?.x).toBe(10);
    expect(s1.byId.get(a)?.x).toBe(75);
    expect(s1.byId.get(b)).toBe(s0.byId.get(b));
    expect(s1.list.map((x) => x.id)).toEqual([frame, a, b]);
    expect([...s1.byId.keys()]).toEqual([frame, a, b]);
    expect(s1.byId.size).toBe(3);

    // Non-order property update (fast path).
    const prevColor = s1.byId.get(b)?.color;
    updateShape(doc, b, { color: "blue" }, LOCAL);
    const s2 = store.now();
    expect(s1.byId.get(b)?.color).toBe(prevColor);
    expect(s2.byId.get(b)?.color).toBe("blue");

    // Reorder z (slow path triggers re-sort).
    arrangeShapes(doc, [a], "front", LOCAL);
    const s3 = store.now();
    expect(s3.list.map((x) => x.id)).toEqual([frame, b, a]);
    expect(s3.byId.get(a)?.id).toBe(a);
    expect(s2.list.map((x) => x.id)).toEqual([frame, a, b]);

    // Delete (slow path).
    deleteShapes(doc, [b], LOCAL);
    const s4 = store.now();
    expect(s4.list.map((x) => x.id)).toEqual([frame, a]);
    expect(s4.byId.has(b)).toBe(false);
    expect(s4.byId.size).toBe(2);

    store.detach();
  });
});

describe("useDirectory caching parity", () => {
  test("nameColorOf returns stable tuples and mentionTone caches case-insensitively", () => {
    const t = ((k: string) => k) as unknown as TFunction;
    const dir = buildDirectory(
      {
        agents: [
          {
            id: "a1",
            orgId: "o1",
            name: "Ada",
            handle: "ada",
            role: "dev",
            instructions: "",
            model: "auto",
            listed: true,
            createdAt: "",
            updatedAt: "",
          },
        ] as never,
        former: [],
        members: [
          {
            userId: "u1",
            name: "Maria",
            email: "m@example.com",
            handle: "maria",
            role: "member",
            roleIds: ["r1"],
          },
        ] as never,
        roles: {
          roles: [
            {
              id: "r1",
              orgId: "o1",
              name: "Design",
              kind: "custom",
              position: 1,
              color: "violet",
              hoist: false,
              permissions: [],
            },
          ],
        } as never,
        agentsPending: false,
        membersPending: false,
      },
      t,
    );

    const a1 = dir.nameColorOf({ type: "agent", id: "a1" });
    const a2 = dir.nameColorOf({ type: "agent", id: "a1" });
    expect(a1).toBeDefined();
    expect(a1).toBe(a2);

    const m1 = dir.nameColorOf({ type: "person", id: "u1" });
    const m2 = dir.nameColorOf({ type: "person", id: "u1" });
    expect(m1).toBeDefined();
    expect(m1).toBe(m2);

    expect(dir.mentionTone("Ada")).toBe(dir.mentionTone("ada"));
    expect(dir.mentionTone("MARIA")).toBe(dir.mentionTone("maria"));
    expect(dir.mentionTone("nobody")).toBeUndefined();
    expect(dir.mentionName("ADA")).toBe("Ada");
  });
});

describe("chat passages fast-path parity", () => {
  test("selectedPassages handles single-message fast-path, multi-message fallback, and cross-view rejection", () => {
    const host = document.createElement("div");
    host.className = "shell__main--chat";
    host.innerHTML = `
      <div class="msg"><div class="md--message"><p>First message words</p></div></div>
      <div class="msg"><div class="md--message"><p>Second message words</p></div></div>
    `;
    document.body.appendChild(host);
    try {
      const ps = host.querySelectorAll("p");
      const firstText = ps[0]?.firstChild as Text;
      const secondText = ps[1]?.firstChild as Text;

      // Single message fast-path
      const r1 = document.createRange();
      r1.setStart(firstText, 0);
      r1.setEnd(firstText, 13);
      const sel1 = {
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: firstText,
        getRangeAt: () => r1,
      } as unknown as Selection;
      expect(selectedPassages(host, sel1)).toEqual(["First message"]);

      // Multi-message fallback
      const r2 = document.createRange();
      r2.setStart(firstText, 6);
      r2.setEnd(secondText, 6);
      const sel2 = {
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: firstText,
        getRangeAt: () => r2,
      } as unknown as Selection;
      expect(selectedPassages(host, sel2)).toEqual(["message words", "Second"]);

      // Cross-conversation rejection
      const otherView = document.createElement("div");
      otherView.className = "shell__main--chat";
      expect(selectedPassages(otherView, sel1)).toEqual([]);
    } finally {
      host.remove();
    }
  });
});

describe("wavBase64 bit-exact parity", () => {
  function referenceWavBase64(pcm: Int16Array): string {
    const bytes = new Uint8Array(44 + pcm.length * 2);
    const view = new DataView(bytes.buffer);
    const tag = (at: number, word: string) => {
      for (let i = 0; i < word.length; i++) bytes[at + i] = word.charCodeAt(i);
    };
    tag(0, "RIFF");
    view.setUint32(4, bytes.length - 8, true);
    tag(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, RATE, true);
    view.setUint32(28, RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    tag(36, "data");
    view.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i] ?? 0, true);
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  }

  test("matches byte-by-byte reference for empty, signed extremes, subarrays, and large chunks", () => {
    const cases: Int16Array[] = [
      new Int16Array(0),
      new Int16Array([-32768, -1, 0, 1, 32767]),
      new Int16Array(new Int16Array([10, 20, -300, 4000, -5000, 600]).buffer, 4, 3),
    ];
    const large = new Int16Array(16_000 * 5);
    for (let i = 0; i < large.length; i++) large[i] = ((i * 251) % 65536) - 32768;
    cases.push(large);

    for (const pcm of cases) {
      expect(wavBase64(pcm)).toBe(referenceWavBase64(pcm));
    }
  });
});

describe("cached Intl helpers", () => {
  test("caches identical formatter instances regardless of option key order and matches native output", () => {
    const nf1 = numberFormat("pt-BR", { maximumFractionDigits: 1, useGrouping: false });
    const nf2 = numberFormat("pt-BR", { useGrouping: false, maximumFractionDigits: 1 });
    expect(nf1).toBe(nf2);
    expect(formatNumber("pt-BR", 1234.56, { maximumFractionDigits: 1 })).toBe(
      new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 }).format(1234.56),
    );

    const d = new Date("2026-12-27T12:34:00Z");
    const dt1 = dateTimeFormat("en-US", { month: "short", day: "numeric" });
    const dt2 = dateTimeFormat("en-US", { day: "numeric", month: "short" });
    expect(dt1).toBe(dt2);
    expect(formatDateTime("en-US", d, { month: "short", day: "numeric" })).toBe(
      new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(d),
    );
    expect(formatDateTime("en-US", "not-a-date")).toBe("Invalid Date");

    expect(relativeTimeFormat("en-US", { numeric: "auto" }).format(0, "day")).toBe(
      new Intl.RelativeTimeFormat("en-US", { numeric: "auto" }).format(0, "day"),
    );
    expect(listFormat("en-US", { type: "conjunction" }).format(["A", "B", "C"])).toBe(
      new Intl.ListFormat("en-US", { type: "conjunction" }).format(["A", "B", "C"]),
    );
    expect(displayNames("en-US", { type: "language" }).of("pt")).toBe(
      new Intl.DisplayNames(["en-US"], { type: "language" }).of("pt"),
    );

    // Bounded LRU handles > 128 distinct option combinations without error.
    for (let i = 0; i < 140; i++) {
      numberFormat("en-US", { minimumIntegerDigits: (i % 20) + 1, minimumFractionDigits: i % 10 });
    }
  });
});

describe("decoupled sidebar title helpers match full dictionaries", () => {
  test("marketplace and video-review leaf title helpers match words.ts for all locales", () => {
    for (const lang of ["en", "en-US", "pt", "pt-BR", "es"]) {
      expect(marketplaceTitle(lang)).toBe(marketplaceWords(lang).title);
      expect(marketplaceCardTitle(lang)).toBe(marketplaceWords(lang).publishing.cardTitle);
      expect(reviewTitle(lang)).toBe(reviewWords(lang).title);
    }
  });
});

describe("useKeepWithNext avoids redundant margin rewrites", () => {
  test("shifts a split section once and keeps margin stable on subsequent frames", () => {
    const callbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    function SidebarList({ dep }: { dep: number }) {
      const listRef = useRef<HTMLDivElement>(null);
      const below = useKeepWithNext(listRef, [dep]);
      return (
        <div>
          <div ref={listRef} data-testid="list">
            <div className="sidebar__section" data-testid="sec-1">
              <div className="sidebar__section-head">
                <span className="sidebar__label">First</span>
              </div>
              <div className="sidebar__section-body">
                <div>Row 1</div>
              </div>
            </div>
            <div className="sidebar__section" data-testid="sec-2">
              <div className="sidebar__section-head">
                <span className="sidebar__label">Second</span>
              </div>
              <div className="sidebar__section-body">
                <div>Row 2</div>
              </div>
            </div>
          </div>
          <span data-testid="below">{below?.label ?? ""}</span>
        </div>
      );
    }

    try {
      const view = render(<SidebarList dep={0} />);
      const list = view.getByTestId("list");
      const sec1 = view.getByTestId("sec-1");
      const sec2 = view.getByTestId("sec-2");
      Object.defineProperty(list, "clientHeight", { configurable: true, value: 200 });
      list.getBoundingClientRect = () => new DOMRect(0, 0, 240, 200);
      const sec1Head = sec1.querySelector(".sidebar__section-head");
      const sec1Row = sec1.querySelector(".sidebar__section-body")?.firstElementChild;
      const sec2Head = sec2.querySelector(".sidebar__section-head");
      const sec2Row = sec2.querySelector(".sidebar__section-body")?.firstElementChild;
      if (!sec1Head || !sec1Row || !sec2Head || !sec2Row) throw new Error("expected sidebar rows");
      sec1Head.getBoundingClientRect = () => new DOMRect(0, 10, 240, 24);
      sec1Row.getBoundingClientRect = () => new DOMRect(0, 40, 240, 32);

      // sec2 head is at y=180 (inside fold 200), first row at y=204..236 (center 220 > fold 200) -> shifts by 20px.
      const sec2Margin = () => Number.parseFloat(sec2.style.marginTop || "0");
      sec2Head.getBoundingClientRect = () => new DOMRect(0, 180 + sec2Margin(), 240, 24);
      sec2Row.getBoundingClientRect = () => new DOMRect(0, 204 + sec2Margin(), 240, 32);

      // Flush initial rAF
      act(() => {
        for (const cb of callbacks.splice(0)) cb(16);
      });
      expect(sec2.style.marginTop).toBe("20px");

      // Re-render with changed dep (simulating unread count update): marginTop should NOT be cleared or rewritten.
      let writes = 0;
      const origSet = sec2.style.setProperty.bind(sec2.style);
      const origRemove = sec2.style.removeProperty.bind(sec2.style);
      sec2.style.setProperty = (...args) => {
        writes++;
        return origSet(...args);
      };
      sec2.style.removeProperty = (...args) => {
        writes++;
        return origRemove(...args);
      };
      view.rerender(<SidebarList dep={1} />);
      act(() => {
        for (const cb of callbacks.splice(0)) cb(32);
      });
      expect(sec2.style.marginTop).toBe("20px");
      expect(writes).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });
});
