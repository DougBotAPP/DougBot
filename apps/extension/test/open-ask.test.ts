import { describe, expect, it } from "bun:test";
import { cleanOpenAsk, fromServer, openAskOf, openAskPanelPath, openableUrl, panelAskOf } from "../src/open-ask";

const ASK = "0193f2a4-7b1c-7d2e-8f00-1234567890ab";
const ORG = "6c1d2f0e-1111-4222-8333-444455556666";
const AGENT = "9a8b7c6d-aaaa-4bbb-8ccc-dddd0000eeee";
const good = { ask: ASK, url: "https://loja.example/pedido?x=1", org: ORG, agent: AGENT };

describe("open it in my browser (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18)", () => {
  it("takes the card's click only as the button carries it", () => {
    expect(cleanOpenAsk({ __dougbotOpenAsk: 1, ...good })).toEqual(good);
    expect(cleanOpenAsk({ ...good, ask: "not-a-uuid" })).toBeNull();
    expect(cleanOpenAsk({ ...good, url: "javascript:alert(1)" })).toBeNull();
    expect(cleanOpenAsk({ ...good, url: "chrome://settings" })).toBeNull();
    expect(cleanOpenAsk({ ...good, url: "https://user:pw@loja.example/" })).toBeNull();
    expect(cleanOpenAsk({ ...good, org: "a b" })).toBeNull();
    expect(cleanOpenAsk({ ...good, agent: undefined })).toBeNull();
    expect(cleanOpenAsk(null)).toBeNull();
  });

  it("reads the button's attributes", () => {
    const attrs: Record<string, string> = {
      "data-dougbot-open": ASK,
      "data-dougbot-url": good.url,
      "data-dougbot-org": ORG,
      "data-dougbot-agent": AGENT,
    };
    expect(openAskOf({ getAttribute: (n) => attrs[n] ?? null })).toEqual(good);
    expect(openAskOf({ getAttribute: (n) => (n === "data-dougbot-url" ? null : (attrs[n] ?? null)) })).toBeNull();
  });

  it("opens only web addresses", () => {
    expect(openableUrl("http://192.168.0.10:3000/a")).toBe("http://192.168.0.10:3000/a");
    expect(openableUrl("file:///etc/passwd")).toBeNull();
    expect(openableUrl(`https://a.example/${"x".repeat(2100)}`)).toBeNull();
  });

  it("binds the new tab's panel to the request, and the panel reads it back", () => {
    const path = openAskPanelPath(42, good);
    expect(path.startsWith("panel.html?tab=42&")).toBe(true);
    expect(panelAskOf(path.slice("panel.html".length))).toEqual({ ask: ASK, org: ORG, agent: AGENT });
    expect(panelAskOf("?tab=42")).toBeNull();
    expect(panelAskOf(`?tab=42&ask=${ASK}&org=${ORG}`)).toBeNull();
  });

  it("takes a click only from the server the extension is set to, port included", () => {
    expect(fromServer("https://dougbot.app/org/x/c/1", "https://dougbot.app")).toBe(true);
    expect(fromServer("https://dougbot.app.evil.example/", "https://dougbot.app")).toBe(false);
    expect(fromServer("http://192.168.0.10:3001/", "http://192.168.0.10:3000")).toBe(false);
    expect(fromServer(undefined, "https://dougbot.app")).toBe(false);
    expect(fromServer("https://dougbot.app/", null)).toBe(false);
  });
});
