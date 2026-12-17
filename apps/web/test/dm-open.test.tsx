import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent } from "@testing-library/react";
import { ADA_ID, createFakeApi, NOW, ORG_ID, seedDm, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/**
 * A DM whose messages land before the directory (a cold load). It is a DM from its address alone: opened as a group
 * until its agent was known, it landed on the person's own last message and stayed there, away from its end.
 */

const undo: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const restore of undo.splice(0)) restore();
});

describe("a DM opened before the directory answers", () => {
  test("its first rows are drawn as a DM's, with no names, and stay so once the agent is known", async () => {
    const state = seedState();
    const channelId = seedDm(state, { type: "agent", id: ADA_ID }, { body: "Pronto, subi a correção." });
    state.messages.push({
      id: "m-mine",
      channelId,
      threadId: null,
      author: { type: "person", id: state.me?.user.id ?? "" },
      body: "Pode subir a correção?",
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: new Date(Date.now() - 600_000).toISOString(),
    });
    const api = createFakeApi(state);
    const list = api.agents.list.bind(api.agents);
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    api.agents.list = async (...args: Parameters<typeof list>) => {
      await held;
      return list(...args);
    };
    const names = () =>
      [...document.querySelectorAll("[data-message-id]")].map((row) =>
        (row.closest("[data-names]") ?? row.querySelector("[data-names]"))?.getAttribute("data-names"),
      );
    await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
    await settle(8);
    expect(names()).toEqual(["false", "false"]);
    await act(async () => answer());
    await settle(8);
    expect(names()).toEqual(["false", "false"]);
  });
});

/**
 * An unread message opens at its first words. Its late pieces (a routine report's card is loaded apart) have no size
 * when the conversation first draws: it looked short, the list stuck to its end, and the card growing under the words
 * pushed them off the top, so what the list announced was nowhere on screen.
 */
describe("a DM opened with something unread", () => {
  const CLIENT = 600;
  /** A list whose only unread row starts 300 above its end until `grow()` adds what loads late under its words. */
  const openUnread = async () => {
    const state = seedState();
    const channelId = seedDm(
      state,
      { type: "agent", id: ADA_ID },
      { body: "Fechei a conferência de novembro.", unread: 1 },
    );
    const dm = state.dms.find((d) => d.channelId === channelId);
    if (dm) Object.assign(dm, { lastReadAt: new Date(NOW.getTime() - 3_600_000).toISOString() });
    let late = 0;
    const set = (proto: object, key: string, get: (this: HTMLElement) => unknown) => {
      const before = Object.getOwnPropertyDescriptor(proto, key);
      Object.defineProperty(proto, key, { configurable: true, get });
      undo.push(() => {
        if (before) Object.defineProperty(proto, key, before);
        else delete (proto as Record<string, unknown>)[key];
      });
    };
    const isList = (el: Element) => el.classList.contains("channel__messages");
    set(HTMLElement.prototype, "offsetHeight", () => 24);
    set(HTMLElement.prototype, "clientHeight", function () {
      return isList(this) ? CLIENT : 0;
    });
    set(HTMLElement.prototype, "scrollHeight", function () {
      return isList(this) ? 2000 + late : 0;
    });
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      const list = this.closest(".channel__messages");
      const marks = this.classList.contains("channel__unread") || this.dataset.messageId === `m-${channelId}`;
      return list && marks ? new DOMRect(0, 1700 - list.scrollTop, 300, 24) : rect.call(this);
    };
    const landed: Element[] = [];
    const into = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function () {
      landed.push(this);
    };
    const observers: ResizeObserverCallback[] = [];
    const native = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    undo.push(() => {
      HTMLElement.prototype.getBoundingClientRect = rect;
      HTMLElement.prototype.scrollIntoView = into;
      globalThis.ResizeObserver = native;
    });
    await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api: createFakeApi(state) });
    await settle(10);
    const list = screen().getByRole("region", { name: "Mensagens" });
    const grow = async (by: number) => {
      late = by;
      await act(async () => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      await settle(2);
    };
    return { list, landed, grow };
  };

  test("what loads late under its words takes the list to its start, never past it to the end", async () => {
    const { list, landed, grow } = await openUnread();
    // All of it fits: the end shows it.
    expect(list.scrollTop).toBe(2000);
    expect(landed).toHaveLength(0);
    await grow(500);
    expect(landed[0]?.className).toContain("channel__unread");
    expect(list.scrollTop).toBe(2000);
    // …and nothing after it pulls the list to the end.
    await grow(900);
    expect(list.scrollTop).toBe(2000);
  });

  test("a press of the person's ends it: what grows after that is followed at the end", async () => {
    const { list, landed, grow } = await openUnread();
    await act(async () => fireEvent.pointerDown(document.body));
    await grow(500);
    expect(landed).toHaveLength(0);
    expect(list.scrollTop).toBe(2500);
  });
});
