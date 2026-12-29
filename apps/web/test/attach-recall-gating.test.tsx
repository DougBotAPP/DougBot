import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message } from "@dougbot/client";
import { RECALL_MAX, RECALL_REST_PX, RECALL_STEP_PX } from "@dougbot/client/lib/attach-recall";
import { upsertMessage } from "@dougbot/client/lib/message-order";
import { rewriteRows, useRewriteRows } from "@dougbot/client/lib/rewrite";
import { buildTimeline, type TimelineItem } from "@dougbot/client/lib/timeline";
import { act, cleanup, render } from "@testing-library/react";
import { useCallback, useState } from "react";
import { AppProviders } from "@/app/providers";
import { useAttachRecall } from "@/chat/AttachRecall";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { makeServices, settle } from "./render";

afterEach(() => cleanup());

const baseMs = Date.parse("2026-12-01T00:00:00.000Z");

function makeMsg(i: number, overrides: Partial<Message> = {}): Message {
  return {
    id: `m-${String(i).padStart(4, "0")}`,
    channelId: ENG_ID,
    threadId: null,
    author: i % 2 ? { type: "agent", id: "ada" } : { type: "person", id: "u-joao" },
    body: `Mensagem ${i}`,
    mentionedAgentIds: [],
    agentRunId: i % 2 ? `run-${i}` : null,
    createdAt: new Date(baseMs + i * 60_000).toISOString(),
    ...overrides,
  };
}

describe("useAttachRecall gating", () => {
  test("does zero work while closed and populates immediately on hold, menu open, or forgotten-attachment", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    let artifactListCalls = 0;
    const fileAt = new Date(baseMs + 500 * 60_000).toISOString();
    let resolveArtifacts: (() => void) | null = null;
    api.artifacts.page = () => {
      artifactListCalls++;
      return new Promise((resolve) => {
        resolveArtifacts = () =>
          resolve({
            artifacts: [
              {
                id: "file-1",
                orgId: ORG_ID,
                channelId: ENG_ID,
                version: 1,
                title: "capa.png",
                kind: "file",
                createdAt: fileAt,
                updatedAt: fileAt,
              } as never,
            ],
            nextCursor: null,
          });
      });
    };
    const services = makeServices(api);

    let authorCalls = 0;
    let pickedText = "";
    let pickedFile = "";
    let latestRecall!: ReturnType<typeof useAttachRecall<Message>>;
    let pushMessages!: (msgs: Message[]) => void;
    let setActiveDialog!: (active: boolean) => void;

    const initialMessages = Array.from({ length: 120 }, (_, i) => makeMsg(i));

    function Harness() {
      const [messages, setMessages] = useState<Message[]>(initialMessages);
      const [active, setActive] = useState(false);
      pushMessages = setMessages;
      setActiveDialog = setActive;
      const authorOf = useCallback((m: Message) => {
        authorCalls++;
        return m.author.type === "agent" ? "Ada" : "João";
      }, []);
      const recall = useAttachRecall({
        orgId: ORG_ID,
        channelId: ENG_ID,
        messages,
        authorOf,
        active,
        onFile: (f) => {
          pickedFile = f.id;
        },
        onText: (join) => {
          pickedText = join("rascunho");
        },
      });
      latestRecall = recall;
      // Return null instead of mounting RecallPanel standalone so the geometry capture preload
      // does not snapshot an unstyled synthetic `"component"` screen outside ChannelPage.
      return null;
    }

    type PanelProps = {
      mode: "hold" | "keys";
      items: { id: string; text?: string }[];
      index: number | null;
      onIndex: (index: number | null) => void;
      onTake: (item: unknown) => void;
    };
    const panelProps = () => (latestRecall.panel as { props?: PanelProps } | null)?.props ?? null;

    render(
      <AppProviders services={services}>
        <Harness />
      </AppProviders>,
    );

    // Closed at mount: zero `authorOf` calls, zero artifact fetches, and empty `files`.
    expect(authorCalls).toBe(0);
    expect(artifactListCalls).toBe(0);
    expect(latestRecall.files).toEqual([]);
    expect(latestRecall.panel).toBeNull();

    // Arriving messages while closed still do zero work.
    await act(async () => {
      pushMessages([...initialMessages, makeMsg(120), makeMsg(121)]);
    });
    expect(authorCalls).toBe(0);
    expect(artifactListCalls).toBe(0);
    expect(latestRecall.files).toEqual([]);

    // Holding "+" opens the panel immediately and computes only <= RECALL_MAX messages.
    const anchor = { top: 400, left: 20, right: 52, bottom: 432, width: 32, height: 32 } as DOMRect;
    await act(async () => {
      latestRecall.plusHold?.start({ x: 30, y: 400 }, anchor);
    });
    expect(panelProps()?.mode).toBe("hold");
    expect(panelProps()?.items.length).toBe(RECALL_MAX);
    // Only the RECALL_MAX selected messages called `authorOf` (not all 122 messages!).
    expect(authorCalls).toBe(RECALL_MAX);

    // Sliding up 1 step and releasing picks the newest message (`Mensagem 121`).
    await act(async () => {
      latestRecall.plusHold?.move({ x: 30, y: 400 - RECALL_REST_PX });
    });
    await act(async () => {
      latestRecall.plusHold?.end(false);
    });
    expect(pickedText).toBe("rascunho\n\nMensagem 121");
    expect(latestRecall.panel).toBeNull();

    // Once closed again, new incoming messages trigger zero `authorOf` calls.
    const callsAfterClose = authorCalls;
    await act(async () => {
      pushMessages([...initialMessages, makeMsg(120), makeMsg(121), makeMsg(122)]);
    });
    expect(authorCalls).toBe(callsAfterClose);

    // Opening via forgotten-attachment (`active: true` + `want()`) exposes the channel's files once loaded.
    await act(async () => {
      latestRecall.want();
      setActiveDialog(true);
      resolveArtifacts?.();
    });
    await settle(2);
    expect(artifactListCalls).toBeGreaterThan(0);
    expect(latestRecall.files.some((f) => f.file?.id === "file-1")).toBe(true);
    expect(pickedFile).toBe("");

    // Closing forgotten-attachment returns to zero work on subsequent arrivals.
    await act(async () => {
      setActiveDialog(false);
    });
    const callsAfterDialogClose = authorCalls;
    await act(async () => {
      pushMessages([...initialMessages, makeMsg(120), makeMsg(121), makeMsg(122), makeMsg(123)]);
    });
    expect(authorCalls).toBe(callsAfterDialogClose);

    // Opening via "+" menu item ("Desta conversa") opens keyboard mode with `index = 0` highlighted, supports
    // index updates, and closes returning to zero work.
    expect(latestRecall.plusItem).not.toBeNull();
    const onSelect = (latestRecall.plusItem as { props?: { onSelect?: () => void } } | null)?.props?.onSelect;
    expect(typeof onSelect).toBe("function");
    await act(async () => {
      onSelect?.();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(panelProps()?.mode).toBe("keys");
    expect(panelProps()?.index).toBe(0);
    await act(async () => {
      panelProps()?.onIndex(1);
    });
    expect(panelProps()?.index).toBe(1);
    await act(async () => {
      panelProps()?.onTake(undefined);
    });
    expect(latestRecall.panel).toBeNull();

    // Holding "+" and cancelling closes cleanly without picking.
    await act(async () => {
      latestRecall.plusHold?.start({ x: 30, y: 400 }, anchor);
    });
    await act(async () => {
      latestRecall.plusHold?.move({ x: 30, y: 400 - RECALL_REST_PX - RECALL_STEP_PX });
    });
    await act(async () => {
      latestRecall.plusHold?.end(true);
    });
    expect(latestRecall.panel).toBeNull();
  });
});

describe("useRewriteRows incremental hook", () => {
  test("matches full rewriteRows across live appends, animated rewrites, focus changes and reconnects", async () => {
    let latestOut: TimelineItem[] = [];
    let setState!: (next: { items: TimelineItem[]; focus: string | null }) => void;

    function HookHost({ initial }: { initial: TimelineItem[] }) {
      const [s, setS] = useState<{ items: TimelineItem[]; focus: string | null }>({ items: initial, focus: null });
      setState = setS;
      latestOut = useRewriteRows(s.items, s.focus);
      return null;
    }

    const m0 = makeMsg(0, {
      author: { type: "agent", id: "ada" },
      agentRunId: "r0",
      body: "Hoje o café sai por R$ 10 ☕",
    });
    const m1 = makeMsg(1, { author: { type: "person", id: "u-joao" }, agentRunId: null, body: "Troque 10 por 12" });
    let msgs = [m0, m1];
    let tl = buildTimeline(msgs, [], []);
    render(<HookHost initial={tl} />);
    expect(latestOut).toEqual(rewriteRows(tl, null));

    // Appending the matching agent correction triggers live animation (`animate: true`).
    const m2 = makeMsg(2, {
      author: { type: "agent", id: "ada" },
      agentRunId: "r2",
      body: "Hoje o café sai por R$ 12 ☕",
    });
    msgs = upsertMessage(msgs, m2);
    tl = buildTimeline(msgs, [], []);
    await act(async () => setState({ items: tl, focus: null }));
    expect(latestOut).toEqual(rewriteRows(tl, null, m2.id));
    const folded = latestOut.find((i) => i.kind === "message" && i.message.id === m2.id);
    expect(folded?.kind === "message" && folded.message.rewrite?.animate).toBe(true);

    // Appending a subsequent normal message clears `animate: true` cleanly (matches cold `rewriteRows`).
    const m3 = makeMsg(3, { author: { type: "person", id: "u-joao" }, agentRunId: null, body: "Perfeito, obrigado!" });
    msgs = upsertMessage(msgs, m3);
    tl = buildTimeline(msgs, [], []);
    await act(async () => setState({ items: tl, focus: null }));
    expect(latestOut).toEqual(rewriteRows(tl, null));

    // Changing `focus` to `m2.id` unfolds the rewrite immediately.
    await act(async () => setState({ items: tl, focus: m2.id }));
    expect(latestOut).toEqual(rewriteRows(tl, m2.id));

    // Reconnect replacing the entire message array falls back cleanly.
    const freshMsgs = [makeMsg(10), makeMsg(11)];
    const freshTl = buildTimeline(freshMsgs, [], []);
    await act(async () => setState({ items: freshTl, focus: null }));
    expect(latestOut).toEqual(rewriteRows(freshTl, null));
  });
});
