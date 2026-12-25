import { describe, expect, test } from "bun:test";
import {
  chatRouteOf,
  type NavState,
  pagesOver,
  stackAtPlace,
  stackWithChat,
  stackWithTop,
  whereOf,
} from "../../src/features/wide/where";

const tabs = (index: number) => ({
  name: "(tabs)",
  key: "tabs",
  state: { index, routes: [{ name: "(chats)" }, { name: "portal" }] },
});
const root = (app: NavState): NavState => ({
  routes: [{ name: "__root", state: { routes: [{ name: "(app)", state: app }] } }],
});
const chat = (channelId: string, more = {}) => ({ name: "chat/[channelId]", params: { channelId, ...more } });

describe("where the person is", () => {
  test("the place, what is over it and the conversation open", () => {
    expect(whereOf(root({ index: 0, routes: [tabs(1)] }))).toEqual({
      place: "portal",
      over: 0,
      top: "(tabs)",
      channelId: null,
      threadId: null,
    });
    expect(whereOf(root({ index: 1, routes: [tabs(0), chat("c1", { thread: "t1" })] }))).toMatchObject({
      place: "(chats)",
      over: 1,
      channelId: "c1",
      threadId: "t1",
    });
    expect(whereOf(undefined).place).toBe("(chats)");
    // Before the tabs have a state of their own, the address says the place.
    expect(whereOf(root({ routes: [{ name: "(tabs)", params: { screen: "tools" } }] })).place).toBe("tools");
  });

  test("an address of a conversation is its route, any other is not", () => {
    expect(chatRouteOf("/chat/c%201?thread=t1&m=m1")).toEqual(chat("c 1", { thread: "t1", m: "m1" }));
    expect(chatRouteOf("/issues/3")).toBeNull();
  });
});

describe("what the column opens takes the page", () => {
  test("a conversation stands alone over the place, in the room of what was open", () => {
    const app = { index: 2, routes: [tabs(0), chat("c1"), { name: "agent/[id]" }] };
    expect(stackWithChat(app, chat("c2"))?.routes.map((r) => r.name)).toEqual(["(tabs)", "chat/[channelId]"]);
    // The one open is the same view, with its draft; what stood over it goes.
    expect(stackWithChat(app, chat("c1"))?.routes[1]).toBe(app.routes[1] as never);
    expect(stackWithChat({ index: 1, routes: [tabs(0), chat("c1")] }, chat("c1"))).toBeNull();
  });

  test("the state goes back whole: the router ignores a reset without its own key, names and `stale: false`", () => {
    const app = { stale: false, key: "app", routeNames: ["(tabs)"], routeKeySeq: 4, index: 0, routes: [tabs(0)] };
    expect(stackWithChat(app, chat("c1"))).toMatchObject({
      stale: false,
      key: "app",
      routeNames: ["(tabs)"],
      routeKeySeq: 4,
    });
  });

  test("another page lets go of what stood under it, a sheet leaves it there", () => {
    const app = { index: 2, routes: [tabs(0), chat("c1"), { name: "issues/[id]" }] };
    expect(stackWithTop(app, true)?.routes.map((r) => r.name)).toEqual(["(tabs)", "issues/[id]"]);
    expect(stackWithTop(app, false)).toBeNull();
    expect(stackWithTop({ index: 1, routes: [tabs(0), chat("c1")] }, true)).toBeNull();
  });
});

describe("an iPad finds each place as it was left", () => {
  const card = (name: string) => name !== "usage-sheet";

  test("the pages over a place are kept, a sheet and what is over it are not", () => {
    const app = { index: 3, routes: [tabs(0), chat("c1"), { name: "usage-sheet" }, { name: "issues/[id]" }] };
    expect(pagesOver(app, card)).toEqual([chat("c1")]);
    expect(pagesOver({ index: 0, routes: [tabs(0)] }, card)).toEqual([]);
  });

  test("the place and its pages change in one step, so the rail never says the one that was left", () => {
    const app = { key: "app", index: 0, routes: [tabs(1)] };
    const next = stackAtPlace(app, "(chats)", [chat("c1")]);
    expect(whereOf(root(next as NavState))).toMatchObject({ place: "(chats)", over: 1, channelId: "c1" });
    expect(stackAtPlace(app, "nowhere", [])).toBeNull();
  });
});
