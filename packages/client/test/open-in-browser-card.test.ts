import { describe, expect, test } from "bun:test";
import { actionCardOf, browserOpenRequestOf, openInBrowserState } from "../src/lib/action-cards";

const meta = (request: Record<string, unknown>, forUserId: string | null = "u-ana") => ({
  bodyCode: "action_open_in_browser",
  actionCard: {
    kind: "open_in_browser",
    forUserId,
    params: {
      why: "O site bloqueia o meu navegador.",
      request: {
        id: "req-1",
        agentId: "a-1",
        runId: "r-1",
        url: "https://www.loja.example/pedidos",
        host: "loja.example",
        state: "waiting",
        until: "2999-01-01T00:00:00.000Z",
        ...request,
      },
    },
  },
});

describe("the open-in-my-browser card (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18)", () => {
  test("reads the card, its why and its request", () => {
    const card = actionCardOf(meta({}));
    expect(card?.kind).toBe("open_in_browser");
    if (card?.kind !== "open_in_browser") return;
    expect(card.why).toBe("O site bloqueia o meu navegador.");
    expect(card.request).toEqual({
      id: "req-1",
      agentId: "a-1",
      runId: "r-1",
      url: "https://www.loja.example/pedidos",
      host: "loja.example",
      state: "waiting",
      until: "2999-01-01T00:00:00.000Z",
    });
  });

  test("only an http(s) address opens; a missing host comes from the address", () => {
    expect(actionCardOf(meta({ url: "javascript:alert(1)" }))).toBeNull();
    expect(browserOpenRequestOf({ id: "x", url: "file:///etc/passwd" })).toBeNull();
    expect(browserOpenRequestOf({ id: "x", url: "https://www.site.example/a" })?.host).toBe("site.example");
    expect(browserOpenRequestOf({ id: "x", url: "https://a.example", state: "weird" })?.state).toBe("waiting");
  });

  test("the person asked may tap it while it waits and after it expired; others read whose tap it waits on", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    const of = (request: Record<string, unknown>, forUserId: string | null = "u-ana") => {
      const card = actionCardOf(meta(request, forUserId));
      if (card?.kind !== "open_in_browser") throw new Error("not the card");
      return card;
    };
    expect(openInBrowserState(of({}), "u-ana", now)).toBe("open");
    expect(openInBrowserState(of({ state: "expired" }), "u-ana", now)).toBe("open");
    expect(openInBrowserState(of({ until: "2026-12-18T11:00:00Z" }), "u-ana", now)).toBe("open");
    expect(openInBrowserState(of({}), "u-joao", now)).toBe("waiting");
    expect(openInBrowserState(of({ until: "2026-12-18T11:00:00Z" }), "u-joao", now)).toBe("expired");
    expect(openInBrowserState(of({ state: "opened" }), "u-ana", now)).toBe("opened");
    expect(openInBrowserState(of({ state: "declined" }), "u-ana", now)).toBe("declined");
    expect(openInBrowserState(of({}, null), "u-ana", now)).toBe("waiting");
  });
});
