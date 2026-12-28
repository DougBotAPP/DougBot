import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiProvider } from "@dougbot/client/boot";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { ClippedBody } from "@/chat/ClippedBody";
import { MermaidOrCode, setMermaidRenderer } from "@/components/artifacts/Mermaid";
import { OrgProvider } from "@/components/org-context";
import { TableCard } from "@/components/TableCard";
import { createI18n } from "@/i18n";
import { Markdown, splitStreamingMarkdown } from "@/lib/markdown";
import { type MermaidFrame, mermaidInlineFrameDocument, mermaidRunsApart, setMermaidFrame } from "@/lib/mermaid";
import { scanPrint, setPrintWorkerFactory } from "@/lib/print-image";
import { COMPRESSED, compressFile } from "../vite-precompress";
import { splitCriticalCss } from "../vite-split-css";

const WEB = join(import.meta.dir, "..");
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Detached render container so synthetic perf tests never touch document.body or leak into GEOMETRY_OUT. */
function renderDetached(ui: ReactElement) {
  const container = document.createElement("div");
  return render(ui, { container });
}

beforeAll(() => createI18n("pt-BR"));
afterEach(() => {
  cleanup();
  setMermaidFrame(null);
  setMermaidRenderer(null);
  setPrintWorkerFactory(null);
});
afterAll(() => {
  setMermaidFrame(null);
  setMermaidRenderer(null);
  setPrintWorkerFactory(null);
});

describe("Mermaid non-blocking probe, parent-cached nonce frame, and streaming gating", () => {
  test("mermaidRunsApart uses async heartbeat without blocking the main thread synchronously", async () => {
    const posted: unknown[] = [];
    let removed = false;
    const win = { postMessage: (msg: unknown) => posted.push(msg) } as unknown as Window;
    setMermaidFrame(
      (): MermaidFrame => ({
        window: () => (removed ? null : win),
        loaded: Promise.resolve(),
        remove: () => {
          removed = true;
        },
      }),
    );

    const asking = mermaidRunsApart();
    // Deliver ready from the probe frame and verify the main thread stays unblocked during the 60 ms window.
    const start = performance.now();
    window.dispatchEvent(
      new MessageEvent("message", { source: win as unknown as MessageEventSource, data: { ready: true } }),
    );
    await tick();
    expect(posted).toEqual([{ probe: true }]);
    // Measure max synchronous event-loop gap across the probe window (before our fix this was a 60 ms busy-loop).
    let maxGapMs = 0;
    let prev = performance.now();
    const asked = Date.now();
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const now = performance.now();
      const gap = now - prev;
      if (gap > maxGapMs) maxGapMs = gap;
      prev = now;
    }
    expect(maxGapMs).toBeLessThan(55);
    expect(performance.now() - start).toBeGreaterThanOrEqual(40);
    window.dispatchEvent(
      new MessageEvent("message", { source: win as unknown as MessageEventSource, data: { at: asked + 35 } }),
    );
    expect(await asking).toBe(true);
    expect(removed).toBe(true);
  });

  test("mermaidInlineFrameDocument preserves double allow-scripts sandbox and strict nonce CSP", () => {
    const html = mermaidInlineFrameDocument(["window.mermaid={};", "/* frame */"], "nonce123");
    const parse = (src: string) => new DOMParser().parseFromString(src, "text/html");
    const outer = parse(html);
    const outerCsp = outer.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content");
    expect(outerCsp).toBe("default-src 'none'; script-src 'nonce-nonce123'; style-src 'unsafe-inline'; img-src data:");
    const innerIframe = outer.querySelector("iframe");
    expect(innerIframe?.getAttribute("sandbox")).toBe("allow-scripts");
    const inner = parse(innerIframe?.getAttribute("srcdoc") ?? "");
    const innerCsp = inner.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content");
    expect(innerCsp).toBe(outerCsp);
    const scripts = Array.from(inner.querySelectorAll("script"));
    expect(scripts).toHaveLength(2);
    expect(scripts.every((s) => s.getAttribute("nonce") === "nonce123")).toBe(true);
  });

  test("streaming Mermaid and Chart fences stay plain CodeBlocks without invoking Mermaid or polluting cache", async () => {
    const rendered: string[] = [];
    setMermaidRenderer(async (_id, source) => {
      rendered.push(source);
      return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60"/></svg>';
    });
    const partial = "```mermaid\nflowchart LR\n  A -->";
    const view = renderDetached(<Markdown source={partial} streaming />);
    await tick();
    expect(rendered).toEqual([]);
    expect(view.container.querySelector(".code-card__code")?.textContent).toBe("flowchart LR\n  A -->");
    expect(view.container.querySelector(".code-card__preview")).toBeNull();

    const direct = renderDetached(<MermaidOrCode text="flowchart LR\n  A --> B" streaming />);
    await tick();
    expect(rendered).toEqual([]);
    expect(direct.container.querySelector(".code-card__preview")).toBeNull();

    // Streaming chart fence also renders as plain CodeBlock while streaming.
    const chartView = renderDetached(
      <Markdown source={'```chart\n{"type":"bar","labels":["A"],"series":[{"name":"S","values":[1]}]}'} streaming />,
    );
    await tick();
    expect(chartView.container.querySelector(".code-card__code")).not.toBeNull();

    // Once settled (`streaming={false}`), the completed Mermaid fence renders normally.
    const complete = "```mermaid\nflowchart LR\n  A --> B\n```";
    await act(async () => {
      view.rerender(<Markdown source={complete} streaming={false} />);
    });
    await waitFor(() => {
      expect(rendered).toEqual(["flowchart LR\n  A --> B"]);
      expect(view.container.querySelector(".code-card__preview img")).not.toBeNull();
    });
  });
});

describe("Streaming Markdown <details>, lazy TableCard TSV/kinds, and ClippedBody ResizeObserver pause", () => {
  test("streaming <details> splits completed paragraphs inside bare body and preserves all content", () => {
    const body = Array.from({ length: 40 }, (_, i) => `Paragrafo ${i + 1} do detalhe.`).join("\n\n");
    const [prefix, tail] = splitStreamingMarkdown(body);
    expect(prefix).toContain("Paragrafo 39");
    expect(tail).toBe("Paragrafo 40 do detalhe.");

    const md = `<details>\n<summary>Resumo</summary>\n\n${body}\n</details>`;
    const view = renderDetached(<Markdown source={md} variant="message" streaming />);
    const details = view.container.querySelector("details.md__details");
    expect(details).not.toBeNull();
    expect(details?.querySelectorAll("p").length).toBe(40);
    expect(view.container.querySelector(".md")?.getAttribute("data-streaming")).toBe("true");
  });

  test("TableCard computes TSV lazily on Copy click, samples prefix kinds during streaming, and defers Dialog mount", async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    const header = ["#", "Nome", "Total"];
    const align: ("left" | "right" | "center")[] = ["left", "left", "right"];
    const makeRows = (n: number) =>
      Array.from({ length: n }, (_, i) => [String(i + 1), `Item ${i + 1}`, `**${i * 10}**`]);
    const inline = (text: string) => text;

    const view = renderDetached(
      <TableCard header={header} rows={makeRows(50)} align={align} inline={inline} preview streaming />,
    );
    // Closed dialog is never mounted during render/streaming.
    expect(view.container.querySelector(".table-viewer")).toBeNull();
    expect(copied).toEqual([]);
    // Streaming more rows updates label while keeping preview rows bounded and Copy lazy.
    view.rerender(<TableCard header={header} rows={makeRows(120)} align={align} inline={inline} preview streaming />);
    expect(view.container.querySelectorAll("tbody tr")).toHaveLength(8);
    expect(copied).toEqual([]);

    // Settled table classifies all rows and computes TSV only when Copy is clicked.
    view.rerender(<TableCard header={header} rows={makeRows(120)} align={align} inline={inline} preview />);
    const copyBtn = view.container.querySelector(".code-card__copy") as HTMLElement;
    await act(async () => fireEvent.click(copyBtn));
    expect(copied).toHaveLength(1);
    const lines = copied[0]?.split("\n") ?? [];
    expect(lines).toHaveLength(121);
    expect(lines[0]).toBe("#\tNome\tTotal");
    expect(lines[120]).toBe("120\tItem 120\t1190");
  });

  test("ClippedBody pauses ResizeObserver churn while streaming and resumes once settled", () => {
    const origRo = globalThis.ResizeObserver;
    let observeCalls = 0;
    globalThis.ResizeObserver = class {
      observe() {
        observeCalls++;
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const fakeOrg = {
      org: { id: "org-1", name: "Org", chatPrefs: { fullMessages: false } },
      me: { user: { id: "u-1", name: "User" }, organizations: [] },
    } as never;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fakeApi = {} as never;
    const wrap = (node: ReactElement) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={fakeApi}>
          <OrgProvider org={(fakeOrg as { org: never; me: never }).org} me={(fakeOrg as { org: never; me: never }).me}>
            {node}
          </OrgProvider>
        </ApiProvider>
      </QueryClientProvider>
    );
    try {
      const view = renderDetached(
        wrap(
          <ClippedBody>
            {(clip) => <Markdown source="Texto em streaming" variant="message" className={clip} streaming />}
          </ClippedBody>,
        ),
      );
      expect(observeCalls).toBe(0);
      view.rerender(
        wrap(
          <ClippedBody>
            {(clip) => (
              <Markdown source={"Texto em streaming\n\nMais texto"} variant="message" className={clip} streaming />
            )}
          </ClippedBody>,
        ),
      );
      expect(observeCalls).toBe(0);
      // Once streaming completes, ResizeObserver attaches to measure overflow.
      view.rerender(
        wrap(
          <ClippedBody>
            {(clip) => (
              <Markdown
                source={"Texto em streaming\n\nMais texto"}
                variant="message"
                className={clip}
                streaming={false}
              />
            )}
          </ClippedBody>,
        ),
      );
      expect(observeCalls).toBeGreaterThan(0);
    } finally {
      globalThis.ResizeObserver = origRo;
    }
  });
});

describe("WASM precompression, SW .wasm/.gz caching & collision guard, and Tesseract worker pooling", () => {
  test("vite-precompress matches .wasm and emits .br, .zst, and .gz sidecars", async () => {
    expect(COMPRESSED.test("assets/tesseract-core-CfLn0Z7r.wasm")).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "w23-wasm-"));
    try {
      const wasmPath = join(dir, "sample.wasm");
      // Repetitive wasm-like payload > MIN_BYTES (1024 B) so all three codecs produce smaller sidecars.
      const payload = Buffer.concat([
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
        Buffer.alloc(4096, 0x41),
      ]);
      writeFileSync(wasmPath, payload);
      await compressFile(wasmPath);
      for (const ext of [".br", ".zst", ".gz"]) {
        const sidecar = statSync(`${wasmPath}${ext}`);
        expect(sidecar.size).toBeGreaterThan(0);
        expect(sidecar.size).toBeLessThan(payload.length);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sw.js caches .wasm and .gz assets and avoids downloading unrelated files across plainName collision groups", async () => {
    const origin = "https://app.test";
    const swSource = readFileSync(join(WEB, "public/sw.js"), "utf8");
    const store = new Map<string, Map<string, Response>>();
    const pathOf = (r: string | { url: string }) => new URL(typeof r === "string" ? r : r.url, origin).pathname;
    const makeReply = (body: string, headers: Record<string, string> = {}) => {
      const mk = (): Response => {
        const res = new Response(body, { status: 200, headers });
        Object.defineProperty(res, "type", { value: "basic" });
        Object.defineProperty(res, "clone", { value: mk });
        return res;
      };
      return mk();
    };
    const caches = {
      async open(name: string) {
        const entries = store.get(name) ?? new Map<string, Response>();
        store.set(name, entries);
        return {
          match: async (r: string | { url: string }) => entries.get(pathOf(r))?.clone(),
          put: async (r: string | { url: string }, res: Response) => void entries.set(pathOf(r), res),
          delete: async (r: string | { url: string }) => entries.delete(pathOf(r)),
          keys: async () => [...entries.keys()].map((p) => ({ url: origin + p })),
        };
      },
      keys: async () => [...store.keys()],
      delete: async (name: string) => store.delete(name),
    };
    let build = "aaaaaaaa";
    const appFilesFor = (v: string) => [
      `index-${v}.js`,
      `index-${v}.css`,
      `chat-${v}.js`,
      // 4 colliding queries-*.js chunks and 3 colliding org._orgId-*.css chunks in the same build.
      `queries-${v.slice(0, 7)}1.js`,
      `queries-${v.slice(0, 7)}2.js`,
      `queries-${v.slice(0, 7)}3.js`,
      `queries-${v.slice(0, 7)}4.js`,
      `org._orgId-${v.slice(0, 7)}1.css`,
      `org._orgId-${v.slice(0, 7)}2.css`,
      `org._orgId-${v.slice(0, 7)}3.css`,
    ];
    const fetched: string[] = [];
    const fakeFetch = async (r: string | { url: string }) => {
      const path = pathOf(r);
      fetched.push(path);
      if (path === "/app-files.json") return makeReply(JSON.stringify(appFilesFor(build)));
      if (path.startsWith("/assets/")) return makeReply(`body:${path}`);
      return makeReply(
        `<html><head><link rel="stylesheet" href="/assets/index-${build}.css"></head><body><script type="module" src="/assets/index-${build}.js"></script></body></html>`,
      );
    };
    const listeners = new Map<string, (e: unknown) => void>();
    const self = {
      location: { origin },
      addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
      skipWaiting: () => {},
      clients: { claim: async () => {}, get: async () => ({ postMessage: () => {} }) },
    };
    new Function("self", "caches", "fetch", swSource)(self, caches, fakeFetch);

    const req = async (path: string, extra: Record<string, unknown> = {}) => {
      fetched.length = 0;
      const waits: Promise<unknown>[] = [];
      let answer: Promise<Response> | null = null;
      listeners.get("fetch")?.({
        request: { url: origin + path, method: "GET", mode: "cors", destination: "", cache: "default", ...extra },
        resultingClientId: "tab",
        respondWith: (p: Promise<Response>) => {
          answer = p;
        },
        waitUntil: (p: Promise<unknown>) => waits.push(p),
      });
      if (!answer) return null;
      const res = await (answer as Promise<Response>);
      const before = [...fetched];
      await Promise.all(waits);
      return { text: await res.text(), before, all: [...fetched] };
    };

    // 1. Immutable caching of .wasm and .gz assets.
    expect((await req("/assets/tesseract-core-CfLn0Z7r.wasm"))?.before).toEqual([
      "/assets/tesseract-core-CfLn0Z7r.wasm",
    ]);
    expect((await req("/assets/tesseract-core-CfLn0Z7r.wasm"))?.before).toEqual([]);
    expect((await req("/assets/por.traineddata-DF1_vYt7.gz"))?.before).toEqual(["/assets/por.traineddata-DF1_vYt7.gz"]);
    expect((await req("/assets/por.traineddata-DF1_vYt7.gz"))?.before).toEqual([]);

    // 2. Open workspace, cache 1 unambiguous chat chunk + 1 colliding queries chunk + 1 colliding org._orgId.css chunk.
    await req("/org/o1/home", { mode: "navigate", destination: "document" });
    await req("/assets/chat-aaaaaaaa.js");
    await req("/assets/queries-aaaaaaa1.js");
    await req("/assets/org._orgId-aaaaaaa1.css");

    // 3. Deploy new build: unambiguous chat-bbbbbbbb.js is prefetched, but colliding queries/org._orgId groups are NOT fan-out fetched.
    build = "bbbbbbbb";
    const deployOpen = await req("/org/o1/home", { mode: "navigate", destination: "document" });
    expect(deployOpen?.all).toContain("/assets/chat-bbbbbbbb.js");
    expect(deployOpen?.all.filter((p) => p.startsWith("/assets/queries-"))).toEqual([]);
    expect(deployOpen?.all.filter((p) => p.startsWith("/assets/org._orgId-"))).toEqual([]);
  });

  test("print-image pools the OCR worker across consecutive scans, disposes after idle TTL, and terminates on abort", async () => {
    const origCreateImageBitmap = globalThis.createImageBitmap;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    globalThis.createImageBitmap = (async () => ({
      width: 100,
      height: 50,
      close() {},
    })) as unknown as typeof createImageBitmap;
    HTMLCanvasElement.prototype.getContext = (() => ({
      canvas: { width: 100, height: 50 },
      fillStyle: "",
      fillRect() {},
      drawImage() {},
      getImageData: () => ({ width: 100, height: 50, data: new Uint8ClampedArray(100 * 50 * 4) }),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    let spawns = 0;
    let terminates = 0;
    let holdReply: ((data: unknown) => void) | null = null;
    setPrintWorkerFactory(async () => {
      spawns++;
      const fake = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        postMessage() {
          if (holdReply) {
            const cb = holdReply;
            holdReply = null;
            cb(fake);
            return;
          }
          queueMicrotask(() => fake.onmessage?.({ data: [] } as MessageEvent));
        },
        terminate() {
          terminates++;
        },
      };
      return fake as unknown as Worker;
    }, 40);

    try {
      const file = new File(["x"], "shot.png", { type: "image/png" });
      // Consecutive scans reuse one worker without terminating between calls.
      const r1 = await scanPrint(file, new AbortController().signal);
      const r2 = await scanPrint(file, new AbortController().signal);
      expect(r1.unavailable).toBe(false);
      expect(r2.unavailable).toBe(false);
      expect(spawns).toBe(1);
      expect(terminates).toBe(0);

      // Idle TTL expires -> worker terminates cleanly, next scan spawns a fresh worker.
      await new Promise((resolve) => setTimeout(resolve, 65));
      expect(terminates).toBe(1);
      const r3 = await scanPrint(file, new AbortController().signal);
      expect(r3.unavailable).toBe(false);
      expect(spawns).toBe(2);
      expect(terminates).toBe(1);

      // Aborted in-flight scan terminates the poisoned worker immediately.
      const abort = new AbortController();
      holdReply = () => abort.abort();
      const r4 = await scanPrint(file, abort.signal);
      expect(r4.unavailable).toBe(true);
      expect(terminates).toBe(2);
    } finally {
      setPrintWorkerFactory(null);
      globalThis.createImageBitmap = origCreateImageBitmap;
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });
});

describe("Feature chunk un-merging, Manrope critical font-face, and CSS compositor wins", () => {
  test("CallWorkView, WidgetsPage, and SpecBlock lazy-load heavy feature sub-bundles", () => {
    const callWork = readFileSync(join(WEB, "src/live-voice/CallWorkView.tsx"), "utf8");
    for (const mod of ["live/spreadsheet", "live/slides", "live/canvas", "live/document"]) {
      expect(callWork).not.toMatch(new RegExp(`^import\\s+\\{[^}]*\\}\\s+from\\s+"@/components/${mod}"`, "m"));
      expect(callWork).toContain(`import("@/components/${mod}")`);
    }

    const widgetsPage = readFileSync(join(WEB, "src/pages/widgets/WidgetsPage.tsx"), "utf8");
    expect(widgetsPage).not.toMatch(/^import\s+\w+\s+from\s+"\.\/content\.shadow\.css\?inline"/m);
    expect(widgetsPage).toContain('import("./content.shadow.css?inline")');
    expect(widgetsPage).toContain('import("./app.js")');

    const specBlock = readFileSync(join(WEB, "src/components/blocks/SpecBlock.tsx"), "utf8");
    for (const mod of ["BlockPipeline", "CreativeReview", "ImpactParts", "OpeningStudio", "StudioParts"]) {
      expect(specBlock).not.toMatch(new RegExp(`^import\\s+\\{[^}]*\\}\\s+from\\s+"\\./${mod}"`, "m"));
      expect(specBlock).toContain(`import("./${mod}")`);
    }
  });

  test("vite-split-css keeps Manrope Variable @font-face in app-critical.css", () => {
    const css = [
      "@font-face{font-family:Inter Variable;src:url(/assets/inter.woff2)}",
      "@font-face{font-family:Manrope Variable;src:url(/assets/manrope.woff2)}",
      "@font-face{font-family:JetBrains Mono Variable;src:url(/assets/jb.woff2)}",
      ".sidebar{display:flex}",
    ].join("");
    const { critical, deferred } = splitCriticalCss(css);
    expect(critical).toContain("inter.woff2");
    expect(critical).toContain("manrope.woff2");
    expect(critical).not.toContain("jb.woff2");
    expect(deferred).not.toContain("manrope.woff2");
    expect(deferred).toContain("jb.woff2");
  });

  test("live-voice.css, gen-card.css, and task-video.css avoid box-shadow/width animation repaint storms", () => {
    const liveVoice = readFileSync(join(WEB, "src/live-voice/live-voice.css"), "utf8");
    expect(liveVoice).not.toMatch(/box-shadow:[^;]*var\(--lv-level\)/);
    expect(liveVoice).not.toMatch(/transition:\s*box-shadow/);
    expect(liveVoice).toContain(".lv-tile[data-speaking]::before");
    expect(liveVoice).toContain(".lv-tile__face::after");
    expect(liveVoice).toContain(".lv-listen__face::after");
    expect(liveVoice).toContain(".lv-callbar__face::after");

    const genCard = readFileSync(join(WEB, "src/components/artifacts/gen-card.css"), "utf8");
    expect(genCard).not.toMatch(/backdrop-filter\s*:/);
    expect(genCard).not.toMatch(/transition:[^;]*\bwidth\b/);
    expect(genCard).toContain("transform: scaleX(");

    const taskVideo = readFileSync(join(WEB, "src/components/video-review/task-video.css"), "utf8");
    expect(taskVideo).not.toMatch(/transition:[^;]*\bwidth\b/);
    expect(taskVideo).toContain("contain: layout paint style;");
  });
});
