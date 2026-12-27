import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Message, UsageSummary } from "@dougbot/client";
import { addDays, type CalItem, dayEntries, startOfDay, viewDays } from "@dougbot/client/lib/calendar";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { agendaDayGroups } from "@/components/calendar/AgendaView";
import { EventChip } from "@/components/calendar/EventChip";
import { EventDialog } from "@/components/calendar/EventDialog";
import { enterPointer, followPointer, restPointer, scheduleFollowPointer } from "@/components/drive/DriveFolders";
import { SeenMark } from "@/components/MessageReceipts";
import { useMediaQuery } from "@/components/nav-id";
import { ComposerUsage } from "@/components/UsageLine";
import { readImportFiles } from "@/lib/import/archive";
import { RoomCall } from "@/live-voice/room";
import { tar } from "./archives";
import { ADA_ID, createFakeApi, ENG_ID, NOW, ORG_ID, seedState } from "./fake-api";
import { endExit, exitsLast, renderApp, renderPage, screen, settle } from "./render";

afterEach(() => {
  cleanup();
});

const WEB_SRC = join(import.meta.dir, "../src");

describe("calendar EventDialog, EventChip, and AgendaView optimizations", () => {
  test("EventDialog skips mounting form and agenda queries while closed and preserves exitsLast on close", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    let agendaCalls = 0;
    const origAgenda = api.agenda.get;
    api.agenda.get = async (...args) => {
      agendaCalls++;
      return origAgenda(...args);
    };

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen((was) => !was)}>
            ToggleEventDialog
          </button>
          <EventDialog
            open={open}
            draft={null}
            viewZone="UTC"
            event={null}
            onClose={() => setOpen(false)}
            onSave={() => {}}
            saving={false}
          />
        </>
      );
    }

    await renderPage(<Harness />, { api, org: true });
    await settle(3);
    expect(screen().queryByRole("dialog")).toBeNull();
    expect(agendaCalls).toBe(0);

    exitsLast();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "ToggleEventDialog", hidden: true })));
    await settle(3);
    const dialog = screen().getByRole("dialog");
    expect(dialog).toBeTruthy();

    await act(async () => fireEvent.click(screen().getByRole("button", { name: "ToggleEventDialog", hidden: true })));
    await settle(2);
    // Dialog remains mounted for its closing animation under exitsLast until animationEnd completes.
    expect(dialog.getAttribute("data-state")).toBe("closed");
    await endExit(dialog);
    await settle(2);
    expect(screen().queryByRole("dialog")).toBeNull();
  });

  test("EventChip renders exact closed trigger ARIA before mount and opens Popover on first click", async () => {
    const api = createFakeApi(seedState());
    const start = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 10, 0);
    const end = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 11, 0);
    const item: CalItem = {
      key: "ev-1",
      kind: "event",
      source: "person",
      title: "Alinhamento",
      start,
      end,
      allDay: false,
      recurring: false,
      owner: { type: "person", id: "u-walter" },
      people: [{ type: "person", id: "u-walter" }],
    };

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <EventChip
          item={item}
          variant="line"
          open={open}
          onOpenChange={setOpen}
          details={<div data-testid="chip-details">Detalhes do evento</div>}
        />
      );
    }

    await renderPage(<Harness />, { api, org: true });
    await settle(2);
    const chip = screen().getByRole("button", { name: /Alinhamento/ });
    expect(chip.getAttribute("aria-haspopup")).toBe("dialog");
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    expect(chip.getAttribute("data-state")).toBe("closed");
    expect(screen().queryByTestId("chip-details")).toBeNull();

    await act(async () => fireEvent.click(chip));
    await settle(2);
    expect(screen().getByTestId("chip-details").textContent).toBe("Detalhes do evento");
  });

  test("agendaDayGroups matches dayEntries across timed, all-day, multi-day, and routine-band items", () => {
    const base = startOfDay(new Date(2026, 9, 10));
    const days = viewDays("agenda", base);
    const items: CalItem[] = [
      {
        key: "timed-1",
        kind: "event",
        source: "person",
        title: "Daily",
        start: new Date(2026, 9, 11, 10, 0),
        end: new Date(2026, 9, 11, 11, 0),
        allDay: false,
        recurring: false,
        people: [],
      },
      {
        key: "allday-span",
        kind: "event",
        source: "agent",
        title: "Sprint",
        start: new Date(2026, 9, 11, 0, 0),
        end: new Date(2026, 9, 14, 0, 0),
        allDay: true,
        recurring: false,
        people: [],
      },
      {
        key: "routine-single",
        kind: "routine",
        source: "routine",
        title: "Relatorio",
        start: new Date(2026, 9, 11, 9, 0),
        end: new Date(2026, 9, 11, 9, 15),
        allDay: false,
        recurring: true,
        people: [],
      },
      {
        key: "routine-band",
        kind: "routine",
        source: "routine",
        title: "Monitoramento",
        start: new Date(2026, 9, 11, 0, 0),
        end: new Date(2026, 9, 13, 0, 0),
        allDay: true,
        recurring: true,
        runs: [
          new Date(2026, 9, 11, 8, 0),
          new Date(2026, 9, 11, 12, 0),
          new Date(2026, 9, 12, 8, 0),
          new Date(2026, 9, 12, 16, 0),
          new Date(2026, 9, 12, 20, 0),
        ],
        people: [],
      },
      {
        key: "out-of-range",
        kind: "event",
        source: "person",
        title: "Futuro",
        start: addDays(base, 40),
        end: addDays(base, 41),
        allDay: true,
        recurring: false,
        people: [],
      },
    ];

    const expected = days.map((d) => ({ d, list: dayEntries(items, d) })).filter((g) => g.list.length > 0);
    const actual = agendaDayGroups(days, items);
    expect(actual).toEqual(expected);
  });
});

describe("useMediaQuery singleton store", () => {
  test("shares one matchMedia listener across N subscribers, broadcasts changes, and cleans up on unmount", () => {
    const query = "(max-width: 777px)";
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    let addCalls = 0;
    let removeCalls = 0;
    const mql = {
      matches: false,
      media: query,
      addEventListener: (_type: string, fn: (e: MediaQueryListEvent) => void) => {
        addCalls++;
        listeners.add(fn);
      },
      removeEventListener: (_type: string, fn: (e: MediaQueryListEvent) => void) => {
        removeCalls++;
        listeners.delete(fn);
      },
    } as unknown as MediaQueryList;
    const real = window.matchMedia;
    let mmCalls = 0;
    window.matchMedia = ((q: string) => {
      if (q === query) {
        mmCalls++;
        return mql;
      }
      return real.call(window, q);
    }) as typeof window.matchMedia;

    try {
      function Probe({ idx }: { idx: number }) {
        const matched = useMediaQuery(query);
        return <span data-probe={idx}>{matched ? "yes" : "no"}</span>;
      }
      const ids = Array.from({ length: 20 }, (_, n) => `probe-${n + 1}`);
      const { container, unmount } = render(
        <div>
          {ids.map((id, idx) => (
            <Probe key={id} idx={idx} />
          ))}
        </div>,
      );
      expect(mmCalls).toBe(1);
      expect(addCalls).toBe(1);
      expect([...container.querySelectorAll("[data-probe]")].every((el) => el.textContent === "no")).toBe(true);

      act(() => {
        (mql as { matches: boolean }).matches = true;
        for (const fn of listeners) fn({ matches: true } as MediaQueryListEvent);
      });
      expect([...container.querySelectorAll("[data-probe]")].every((el) => el.textContent === "yes")).toBe(true);

      unmount();
      expect(removeCalls).toBe(1);
      expect(listeners.size).toBe(0);
    } finally {
      window.matchMedia = real;
    }
  });
});

describe("MessageReceipts, SeenMark, and ComposerUsage everOpened guards", () => {
  test("MessageReceipts and SeenMark expose closed trigger ARIA and open on first click", async () => {
    const state = seedState();
    const message: Message = {
      id: "m-perf-1",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "person", id: "u-walter" },
      body: "Oi",
      mentionedAgentIds: [ADA_ID],
      agentRunId: null,
      createdAt: NOW.toISOString(),
      receipts: {
        seenBy: [ADA_ID],
        pickedBy: [ADA_ID],
        handled: [{ agentId: ADA_ID, runId: "r-1", status: "done" }],
      },
    } as Message;
    state.messages = [message];
    const api = createFakeApi(state);

    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(6);
    const receiptTrigger = document.querySelector<HTMLButtonElement>(
      `article[data-message-id="m-perf-1"] .ac-receipt__check`,
    );
    expect(receiptTrigger).toBeTruthy();
    expect(receiptTrigger?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(receiptTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(receiptTrigger?.getAttribute("data-state")).toBe("closed");

    await act(async () => fireEvent.click(receiptTrigger as HTMLButtonElement));
    await settle(2);
    expect(screen().getByRole("dialog", { name: "Agentes" })).toBeTruthy();

    cleanup();
    await renderPage(<SeenMark personId="u-joao" />, { api: createFakeApi(seedState()), org: true });
    await settle(4);
    const seenTrigger = document.querySelector<HTMLButtonElement>(".ac-receipt__check");
    expect(seenTrigger).toBeTruthy();
    expect(seenTrigger?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(seenTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(seenTrigger?.getAttribute("data-state")).toBe("closed");

    await act(async () => fireEvent.click(seenTrigger as HTMLButtonElement));
    await settle(2);
    expect(screen().getByRole("dialog", { name: "Vista por João" })).toBeTruthy();
  });

  test("ComposerUsage keeps the same trigger button DOM node while gating Popover until first click", async () => {
    const api = createFakeApi(seedState());
    const usage: UsageSummary = {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      tokens: 1500,
      calls: 1,
      estimated: false,
      costUsd: null,
      models: [],
    };
    api.orgs.usageConversation = async () => usage;

    await renderPage(<ComposerUsage channelId={ENG_ID} />, { api, org: true });
    const trigger = await screen().findByRole("button", { name: "Uso da sessão" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("data-state")).toBe("closed");

    await act(async () => fireEvent.click(trigger));
    await settle(2);
    const dialog = screen().getByRole("dialog", { name: "Uso da sessão" });
    expect(trigger.isConnected).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(within(dialog).getByText(/1\.500/)).toBeTruthy();
  });
});

describe("DriveFolders pointer rect caching and rAF coalescing", () => {
  test("caches DOMRect from pointerenter, coalesces moves per animation frame, and invalidates on leave/resize", () => {
    let mmCalls = 0;
    const media = spyOn(window, "matchMedia").mockImplementation((q: string) => {
      mmCalls++;
      return {
        matches: false,
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as MediaQueryList;
    });
    const frames: FrameRequestCallback[] = [];
    const cancelled: number[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelled.push(id);
    }) as typeof cancelAnimationFrame;

    try {
      const el = document.createElement("li");
      let rectCalls = 0;
      el.getBoundingClientRect = () => {
        rectCalls++;
        return { left: 0, top: 0, width: 200, height: 100 } as DOMRect;
      };

      enterPointer(el);
      expect(rectCalls).toBe(1);
      scheduleFollowPointer(el, { clientX: 50, clientY: 50, pointerType: "mouse" });
      scheduleFollowPointer(el, { clientX: 150, clientY: 50, pointerType: "mouse" });
      scheduleFollowPointer(el, { clientX: 200, clientY: 0, pointerType: "mouse" });
      // Three pointermoves within one frame schedule only one animation frame.
      expect(frames.length).toBe(1);
      expect(mmCalls).toBe(1);
      frames[0]?.(16);
      expect(rectCalls).toBe(1);
      expect(el.style.getPropertyValue("--fold-x")).toBe("22.0px");
      expect(el.style.getPropertyValue("--fold-y")).toBe("-22.0px");

      // Resize invalidates cached DOMRect so the next followPointer re-measures.
      window.dispatchEvent(new Event("resize"));
      followPointer(el, { clientX: 100, clientY: 50, pointerType: "mouse" });
      expect(rectCalls).toBe(2);

      // Leaving cancels any pending frame and clears custom properties + cached rect.
      scheduleFollowPointer(el, { clientX: 180, clientY: 80, pointerType: "mouse" });
      expect(frames.length).toBe(2);
      restPointer(el);
      expect(cancelled).toEqual([2]);
      expect(el.style.getPropertyValue("--fold-x")).toBe("");
    } finally {
      media.mockRestore();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });
});

describe("ArtifactCard lazy boundaries", () => {
  test("ArtifactCard lazy-loads HtmlFrame and MermaidDiagram instead of static imports", () => {
    const code = readFileSync(join(WEB_SRC, "components/artifacts/ArtifactCard.tsx"), "utf8");
    expect(code).not.toMatch(/^import\s+\{[^}]*\bHtmlFrame\b/m);
    expect(code).not.toMatch(/^import\s+\{[^}]*\bMermaidDiagram\b/m);
    expect(code).toContain('import("./HtmlFrame")');
    expect(code).toContain('import("./Mermaid")');
  });
});

describe("public/sw.js IPC and CacheStorage optimizations", () => {
  test("push-clear fetches notifications once and closes only matching tags; assetsCachePromise opens cache once", async () => {
    const source = readFileSync(join(import.meta.dir, "../public/sw.js"), "utf8");
    const listeners = new Map<string, (event: unknown) => void>();
    const closed: string[] = [];
    let getNotificationsCalls = 0;
    const shown = [
      { tag: "n-1", close: () => closed.push("n-1") },
      { tag: "n-keep", close: () => closed.push("n-keep") },
      { tag: "n-25", close: () => closed.push("n-25") },
    ];
    let openCalls = 0;
    const store = new Map<string, Response>();
    const caches = {
      open: async (name: string) => {
        if (name === "dougbot-assets-v1") openCalls++;
        return {
          match: async (req: string | { url: string }) => {
            const key = typeof req === "string" ? req : new URL(req.url).pathname;
            return store.get(key)?.clone();
          },
          put: async (req: string | { url: string }, res: Response) => {
            const key = typeof req === "string" ? req : new URL(req.url).pathname;
            store.set(key, res);
          },
          delete: async (req: string | { url: string }) => {
            const key = typeof req === "string" ? req : new URL(req.url).pathname;
            return store.delete(key);
          },
          keys: async () => [...store.keys()].map((p) => ({ url: `https://app.test${p}` })),
        };
      },
      keys: async () => [],
      delete: async () => true,
    };
    const worker = {
      location: { origin: "https://app.test" },
      addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
      skipWaiting: () => {},
      clients: { claim: async () => {} },
      registration: {
        getNotifications: async () => {
          getNotificationsCalls++;
          return shown;
        },
      },
    };
    const fetch = async (_req: { url: string }) => {
      const r = new Response("ok", { status: 200 });
      Object.defineProperty(r, "type", { value: "basic" });
      return r;
    };
    new Function("self", "caches", "fetch", source)(worker, caches, fetch);

    // 50 tags in push-clear -> exactly 1 getNotifications() IPC call.
    const waits: Promise<unknown>[] = [];
    listeners.get("message")?.({
      data: { type: "push-clear", tags: Array.from({ length: 50 }, (_, i) => `n-${i + 1}`) },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    await Promise.all(waits);
    expect(getNotificationsCalls).toBe(1);
    expect(closed).toEqual(["n-1", "n-25"]);

    // Multiple immutable asset fetches reuse the single memoized assetsCachePromise.
    for (const path of ["/assets/app-12345678.js", "/assets/chat-12345678.js", "/assets/app-12345678.js"]) {
      let response: Promise<Response> | null = null;
      listeners.get("fetch")?.({
        request: { url: `https://app.test${path}`, method: "GET", mode: "cors", destination: "" },
        respondWith: (p: Promise<Response>) => {
          response = p;
        },
        waitUntil: () => {},
      });
      expect(response).not.toBeNull();
      await (response as unknown as Promise<Response>);
    }
    expect(openCalls).toBe(1);
  });
});

describe("live-voice RoomCall teardown and leak fixes", () => {
  test("teardown disconnects all AudioNodes, nulls sink.srcObject, drops local person analyser, and stops delegated ask", async () => {
    const api = createFakeApi(seedState());
    let askCalls = 0;
    api.liveVoice = {
      ...api.liveVoice,
      ask: async () => {
        askCalls++;
        return { askId: "ask-1" };
      },
    };
    const call = new RoomCall({
      api,
      orgId: ORG_ID,
      channelId: ENG_ID,
      me: "u-walter",
      agents: [{ id: ADA_ID, name: "Ada", handle: "ada" }],
      connection: null,
      language: "pt-BR",
    });

    const disconnected: string[] = [];
    const node = (name: string) => ({
      disconnect: () => disconnected.push(name),
    });
    const sink = {
      paused: false,
      srcObject: {} as unknown,
      pause() {
        this.paused = true;
      },
    };
    const internals = call as unknown as {
      micSource: unknown;
      personSources: Map<string, unknown>;
      agentSources: Map<string, unknown>;
      analysers: Map<string, unknown>;
      levels: Map<string, number>;
      voices: Map<string, unknown>;
      personIdle: ReturnType<typeof setTimeout> | null;
      state: { room: { id: string } | null };
      delegated: (agentId: string, delegationId: string) => void;
      teardown: () => void;
    };

    internals.state.room = { id: "room-1" };
    internals.micSource = node("micSource");
    internals.personSources.set("u-joao", node("personSource"));
    internals.agentSources.set(ADA_ID, node("agentSource"));
    internals.analysers.set("person:u-walter", node("meAnalyser"));
    internals.analysers.set(`agent:${ADA_ID}`, node("agentAnalyser"));
    internals.levels.set("person:u-walter", 0.5);
    internals.voices.set(ADA_ID, {
      leg: null,
      input: {},
      inGain: node("inGain"),
      out: null,
      streamSource: node("streamSource"),
      outSource: node("outSource"),
      gain: null,
      sink,
      cut: false,
      said: "",
      idle: setTimeout(() => {}, 60_000),
      greet: setTimeout(() => {}, 60_000),
      seen: 0,
    });
    internals.personIdle = setTimeout(() => {}, 60_000);
    internals.delegated(ADA_ID, "del-1");

    internals.teardown();
    await new Promise((r) => setTimeout(r, 80));

    expect(disconnected).toEqual(
      expect.arrayContaining([
        "micSource",
        "personSource",
        "agentSource",
        "meAnalyser",
        "agentAnalyser",
        "inGain",
        "streamSource",
        "outSource",
      ]),
    );
    expect(sink.paused).toBe(true);
    expect(sink.srcObject).toBeNull();
    expect(internals.analysers.size).toBe(0);
    expect(internals.levels.size).toBe(0);
    expect(internals.personIdle).toBeNull();
    expect(askCalls).toBe(0);
  });
});

describe("React Compiler zero bailouts", () => {
  test("all six previously bailing components compile with 0 CompileError", () => {
    const require = createRequire(import.meta.url);
    const babel = require("@babel/core") as {
      transformSync: (code: string, opts: Record<string, unknown>) => unknown;
    };
    const reactCompiler: unknown = require("babel-plugin-react-compiler");
    const files = [
      "components/widgets/WidgetBoard.tsx",
      "components/ai/ModelPicker.tsx",
      "components/artifacts/Mermaid.tsx",
      "components/RightHandCards.tsx",
      "components/video-review/RecordingLevel.tsx",
      "hooks/useServerBack.ts",
    ];
    for (const rel of files) {
      const full = join(WEB_SRC, rel);
      const errors: string[] = [];
      babel.transformSync(readFileSync(full, "utf8"), {
        filename: full,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            reactCompiler,
            {
              logger: {
                logEvent(_fn: unknown, event: { kind: string; detail?: { reason?: string } }) {
                  if (event.kind === "CompileError") errors.push(event.detail?.reason ?? "CompileError");
                },
              },
            },
          ],
        ],
        configFile: false,
        babelrc: false,
      });
      expect({ rel, errors }).toEqual({ rel, errors: [] });
    }
  });
});

describe("archive Bytes head-pointer queue", () => {
  test("reads a multi-entry tar streamed across many tiny chunks without losing alignment", async () => {
    const entries = Array.from({ length: 120 }, (_, i) => ({
      name: `bundle/notes/doc-${String(i).padStart(3, "0")}.md`,
      data: `Entry ${i}: ${"abcde".repeat(20)}`,
    }));
    const bytes = tar(entries);
    // Wrap bytes in a Blob whose stream() yields 73-byte chunks so Bytes queues and dequeues hundreds of chunks.
    const chunked = {
      size: bytes.length,
      slice: (from?: number, to?: number) => new Blob([bytes.subarray(from ?? 0, to ?? bytes.length)]),
      stream: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 73) {
              controller.enqueue(bytes.subarray(i, Math.min(i + 73, bytes.length)));
            }
            controller.close();
          },
        }),
    } as unknown as Blob;

    const result = await readImportFiles([{ path: "bundle.tar", file: chunked }]);
    expect(result.root).toBe("bundle");
    expect(result.files).toHaveLength(120);
    expect(result.files[0]?.name).toBe("notes/doc-000.md");
    expect(result.files[0]?.text).toBe(`Entry 0: ${"abcde".repeat(20)}`);
    expect(result.files[119]?.name).toBe("notes/doc-119.md");
    expect(result.files[119]?.text).toBe(`Entry 119: ${"abcde".repeat(20)}`);
  });
});
