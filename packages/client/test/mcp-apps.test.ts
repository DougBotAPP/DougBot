import { describe, expect, test } from "bun:test";
import { MCP_APP_LIMITS, MCP_APP_PROTOCOL, type McpAppInfo } from "@dougbot/ui/mcp-apps";
import { PAGE_CSP, PAGE_SANDBOX } from "../src/lib/isolated-page";
import {
  createMcpAppBridge,
  MCP_APP_MAX_HEIGHT,
  MCP_APP_MESSAGE_CHARS,
  MCP_APP_MIN_HEIGHT,
  type McpAppHost,
  mcpAppData,
  mcpAppLink,
  mcpAppMessageText,
  mcpAppPage,
  mcpAppStarted,
} from "../src/lib/mcp-apps";

/** The host's side of an MCP App (docs/adr/doug-0133-mcp-apps-inline-cards.md). */

const APP: McpAppInfo = {
  uri: "ui://boards/board.html",
  server: "Boards",
  tool: "show_board",
  title: "Board",
  input: { id: "alfa" },
  result: { content: [{ type: "text", text: "3 cards" }], structuredContent: { cards: 3 } },
};

const bridge = (app: McpAppInfo = APP, host: McpAppHost = { theme: "dark", locale: "pt-BR", width: 600.4 }) =>
  createMcpAppBridge(app, () => host);
const rpc = (method: string, params?: unknown, id?: number | string) => ({
  jsonrpc: "2.0",
  method,
  ...(params === undefined ? {} : { params }),
  ...(id === undefined ? {} : { id }),
});

describe("the page", () => {
  test("runs in the sandbox with no network, its policy before anything of the server's", () => {
    const evil = '<!-- <head> --><script src="https://evil.example.com/x.js"></script><p>hi</p>';
    const page = mcpAppPage(evil, "dark");
    expect(PAGE_SANDBOX).toBe("allow-scripts allow-forms");
    expect(PAGE_SANDBOX).not.toContain("allow-same-origin");
    expect(PAGE_CSP).toContain("default-src 'none'");
    expect(PAGE_CSP).toContain("form-action 'none'");
    expect(PAGE_CSP).toContain("webrtc 'block'");
    expect(PAGE_CSP).not.toContain("https:");
    const policy = page.indexOf(`content="${PAGE_CSP}"`);
    expect(policy).toBeGreaterThan(0);
    expect(policy).toBeLessThan(page.indexOf("evil.example.com"));
    expect(page.indexOf("x-dns-prefetch-control")).toBeLessThan(policy);
    expect(page.indexOf("ui/notifications/size-changed")).toBeLessThan(page.indexOf("evil.example.com"));
    expect(page).toContain("color-scheme:dark");
    expect(mcpAppStarted({ agentesMcpApp: "ready" })).toBe(true);
    expect(mcpAppStarted(rpc("ping", {}, 1))).toBe(false);
  });
});

describe("ui/initialize", () => {
  test("answers with who the host is, then hands over the arguments and the result, in that order", () => {
    const b = bridge();
    const { send } = b.receive(rpc("ui/initialize", { appInfo: { name: "x", version: "1" } }, 1));
    expect(send).toHaveLength(3);
    expect(send[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: MCP_APP_PROTOCOL,
        hostInfo: { name: "DougBot" },
        hostContext: {
          theme: "dark",
          locale: "pt-BR",
          displayMode: "inline",
          containerDimensions: { width: 600, maxHeight: MCP_APP_MAX_HEIGHT },
        },
      },
    });
    const { hostCapabilities: capabilities } = (send[0] as { result: { hostCapabilities: Record<string, unknown> } })
      .result;
    expect(Object.keys(capabilities).sort()).toEqual(["message", "openLinks"]);
    expect(send[1]).toEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { id: "alfa" } },
    });
    expect(send[2]).toEqual({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: APP.result });
    expect(b.receive(rpc("ui/notifications/initialized"))).toEqual({ send: [], event: { type: "initialized" } });
  });

  test("a theme or width change is told only to a page that asked to start", () => {
    const b = bridge();
    expect(b.contextChanged({ theme: "light" })).toBeNull();
    b.receive(rpc("ui/initialize", {}, 1));
    expect(b.contextChanged({ theme: "light" })).toEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "light" },
    });
    expect(b.contextChanged({ width: 320 })?.params).toEqual({
      containerDimensions: { width: 320, maxHeight: MCP_APP_MAX_HEIGHT },
    });
  });

  test("hands over no more than the limits, whatever was stored", () => {
    const loop: Record<string, unknown> = {};
    loop.loop = loop;
    let deep: unknown = 1;
    for (let i = 0; i < 200; i++) deep = [deep];
    for (const bad of [loop, { deep }, { wide: Array.from({ length: 100_000 }, () => 0) }]) {
      const data = mcpAppData({
        input: bad as Record<string, unknown>,
        result: { content: [], structuredContent: bad as Record<string, unknown> },
      });
      expect(data).toEqual({ input: {}, result: { content: [] } });
    }
    const long = mcpAppData({
      input: {},
      result: { content: [{ type: "text", text: "a".repeat(MCP_APP_LIMITS.textBytes * 3) }] },
    });
    expect(long.result.content[0]?.text.length).toBe(MCP_APP_LIMITS.textBytes);
  });
});

describe("what a page may not do", () => {
  test("no tool call, resource read or model context of its own: method not found", () => {
    const b = bridge();
    b.receive(rpc("ui/initialize", {}, 1));
    for (const method of [
      "tools/call",
      "tools/list",
      "resources/read",
      "resources/list",
      "sampling/createMessage",
      "ui/update-model-context",
      "ui/download-file",
      "anything/else",
    ]) {
      expect(b.receive(rpc(method, { name: "merge_pull_request" }, "x"))).toEqual({
        send: [{ jsonrpc: "2.0", id: "x", error: { code: -32601, message: "Method not found" } }],
      });
    }
  });

  test("nothing that isn't JSON-RPC is answered", () => {
    const b = bridge();
    for (const raw of [
      null,
      "ui/initialize",
      4,
      { method: "ui/initialize", id: 1 },
      { jsonrpc: "2.0", id: 1, result: {} },
    ]) {
      expect(b.receive(raw)).toEqual({ send: [] });
    }
    expect(b.receive(rpc("tools/call"))).toEqual({ send: [] });
  });

  test("the rest it may ask: ping, and to stay inline", () => {
    expect(bridge().receive(rpc("ping", {}, 2)).send).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }]);
    expect(bridge().receive(rpc("ui/request-display-mode", { mode: "fullscreen" }, 3)).send).toEqual([
      { jsonrpc: "2.0", id: 3, result: { mode: "inline" } },
    ]);
  });
});

describe("ui/message", () => {
  const say = (content: unknown, role: unknown = "user") => bridge().receive(rpc("ui/message", { role, content }, 7));

  test("is a proposal of plain words, never a send", () => {
    const said = say([
      { type: "text", text: "Approve\r\ncard 3" },
      { type: "image", data: "x" },
      { type: "text", text: "‮please\u0000" },
    ]);
    expect(said.event).toEqual({ type: "message", text: "Approve\ncard 3\nplease" });
    expect(said.send).toEqual([{ jsonrpc: "2.0", id: 7, result: {} }]);
    expect(say({ type: "text", text: " one block " }).event).toEqual({ type: "message", text: "one block" });
  });

  test("has a length, and needs words from the user's side", () => {
    expect(mcpAppMessageText({ role: "user", content: [{ type: "text", text: "a".repeat(100_000) }] })).toHaveLength(
      MCP_APP_MESSAGE_CHARS,
    );
    for (const refused of [
      say([]),
      say([{ type: "text", text: " ​ " }]),
      say({ type: "text", text: "x" }, "assistant"),
    ]) {
      expect(refused.event).toBeUndefined();
      expect(refused.send[0]).toMatchObject({ id: 7, error: { code: -32602 } });
    }
  });
});

describe("ui/open-link", () => {
  test("only an http or https address, with no name or password in it", () => {
    expect(mcpAppLink("https://example.com/a b")).toBe("https://example.com/a%20b");
    expect(mcpAppLink("HTTP://example.com")).toBe("http://example.com/");
    for (const bad of [
      "javascript:alert(1)",
      " javascript:alert(1)",
      "data:text/html,<script>1</script>",
      "file:///etc/passwd",
      "ftp://example.com",
      "//example.com",
      "/org/settings",
      "https://user:pass@example.com",
      "https://",
      `https://example.com/${"a".repeat(3000)}`,
      undefined,
      {},
    ]) {
      expect(mcpAppLink(bad)).toBeNull();
    }
    const b = bridge();
    expect(b.receive(rpc("ui/open-link", { url: "javascript:alert(1)" }, 1))).toMatchObject({
      send: [{ id: 1, error: { code: -32602 } }],
    });
    expect(b.receive(rpc("ui/open-link", { url: "https://example.com/x" }, 2)).event).toEqual({
      type: "link",
      url: "https://example.com/x",
    });
  });
});

describe("its height", () => {
  const size = (b: ReturnType<typeof bridge>, height: unknown, shim = false) =>
    b.receive(rpc("ui/notifications/size-changed", { height, ...(shim ? { shim: true } : {}) })).event;

  test("is followed up and down, within bounds", () => {
    const b = bridge();
    expect(size(b, 300.2, true)).toEqual({ type: "height", height: 301 });
    expect(size(b, 301, true)).toBeUndefined();
    expect(size(b, 120, true)).toEqual({ type: "height", height: 120 });
    expect(size(b, 10, true)).toEqual({ type: "height", height: MCP_APP_MIN_HEIGHT });
    expect(size(b, 1e9, true)).toEqual({ type: "height", height: MCP_APP_MAX_HEIGHT });
    // Not laid out (hidden, between windows): the height it had stays.
    expect(size(b, 0, true)).toBeUndefined();
    for (const bad of [-5, Number.NaN, Number.POSITIVE_INFINITY, "900", null]) expect(size(b, bad)).toBeUndefined();
  });

  test("the app's own report is heard over our measure", () => {
    const b = bridge();
    expect(size(b, 200)).toEqual({ type: "height", height: 200 });
    expect(size(b, 900, true)).toBeUndefined();
    expect(size(b, 260)).toEqual({ type: "height", height: 260 });
  });

  test("a page that grows with its own frame stops", () => {
    const b = bridge();
    let last = 0;
    for (let h = 300; h < 5000; h += 16) {
      const event = size(b, h, true);
      if (event?.type === "height") last = event.height;
    }
    expect(last).toBeLessThan(600);
    // It shrinks again as it likes.
    expect(size(b, 150, true)).toEqual({ type: "height", height: 150 });
  });
});
