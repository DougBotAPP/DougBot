import { expect, test } from "bun:test";
import { MCP_APP_MIME } from "@dougbot/ui/mcp-apps";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { jsonRpcMembers, mcpSessionOver, tolerantMcpFetch } from "../src/connectors/mcp";
import { serverKey } from "../src/connectors/oauth-mcp";

const encoder = new TextEncoder();
const endings = ["\r", "\n", "\r\n"];
const answer = { jsonrpc: "2.0", id: 0, result: { text: "ação 😀", extra: true } };
const data = `data: ${JSON.stringify(answer)}`;
const lost = 'data: {"jsonrpc":"2.0","id":0,"error":{"code":-32000,"message":"Connection closed"}}';

function send(chunks: Uint8Array[], open = false) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (!open) controller.close();
    },
  });
  const fetch = tolerantMcpFetch(
    async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
  );
  return fetch("https://example.test/mcp", { method: "POST", body: JSON.stringify({ method: "tools/list", id: 0 }) });
}

// 25df3cfbbe, 5673663074
test("every byte split delivers the same multiline message, including split UTF-8 and split CRLF", async () => {
  for (const end of endings) {
    const bytes = encoder.encode(
      [
        ": hello",
        "event: message",
        'data: {"jsonrpc":"2.0", "extra":false,',
        `data:"id":0,"result":${JSON.stringify(answer.result)}}`,
        "",
        "",
      ].join(end),
    );
    for (let i = 0; i <= bytes.length; i++) {
      const response = await send([bytes.slice(0, i), bytes.slice(i)]);
      expect(await response.text()).toBe(`: hello\nevent: message\n${data}\n\n`);
    }
  }
});

test("a blank line dispatches an answer immediately even if the server leaves the connection open", async () => {
  for (const end of endings) {
    const response = await send([encoder.encode(data + end + end)], true);
    if (!response.body) throw new Error("Missing stream");
    const reader = response.body.getReader();
    try {
      const first = await Promise.race([reader.read(), Bun.sleep(500).then(() => null)]);
      expect(new TextDecoder().decode(first?.value)).toContain(data);
    } finally {
      await reader.cancel();
    }
  }
});

// a6075268e5
test("an interrupted event cannot answer a request or supply its resumption token", async () => {
  for (const end of endings)
    for (const prefix of ["", `id: 7${end}`, `event: message${end}`])
      for (const line of [data, data.slice(0, -1), "data:"])
        for (const tail of ["", end]) {
          const body = await (await send([encoder.encode(prefix + line + tail)])).text();
          expect(body).toContain(lost);
          expect(body).not.toContain(line === "data:" ? "data:\n" : line);
        }
});

test("only dispatched messages or valid resumption tokens suppress a connection error", async () => {
  for (const end of endings) {
    for (const event of ["event: progress", "event: other", "id: ", "id: a\0b", "id: a\nid:"]) {
      const line = event.startsWith("id:") ? "data:" : data;
      expect(await (await send([encoder.encode([event, line, "", ""].join(end))])).text()).toContain(lost);
    }
    for (const line of [`${data + end}data: invalid`, 'data: {"id":0,"result":{}}', data.replace('"id":0', '"id":1')])
      expect(await (await send([encoder.encode(line + end + end)])).text()).toContain(lost);
    for (const line of [data, "id: token\ndata:", `event: message\n${data}`])
      expect(await (await send([encoder.encode(line + end + end)])).text()).not.toContain(lost);
  }
});

// 5673663074
test("normalizing a JSON-RPC batch twice preserves the first result and leaves nested fields alone", () => {
  for (const extra of ["source", "fonte", "constructor", "__proto__"])
    for (const text of [null, 0, false, "ok", [1], { [extra]: 2 }]) {
      const block = { type: "text", text, [extra]: 1 };
      const result = { content: [block], [extra]: "keep" };
      const batch = [
        { ...answer, result, [extra]: 3 },
        { jsonrpc: "2.0", method: "notify", params: result, [extra]: 1 },
      ];
      const once = jsonRpcMembers(batch);
      expect(once).toEqual([
        {
          ...answer,
          result: {
            ...result,
            content: [{ ...block, text: text === null ? "" : typeof text === "string" ? text : JSON.stringify(text) }],
          },
        },
        { jsonrpc: "2.0", method: "notify", params: result },
      ]);
      expect(jsonRpcMembers(once)).toEqual(once);
      expect(block.text).toBe(text);
    }
});

// 78ae023a3a
test("a server key is idempotent and only its trailing slash run disappears", () => {
  for (const inside of [0, 1, 2, 100, 10000])
    for (const trailing of [0, 1, 2, 100, 10000]) {
      const url = `https://EXAMPLE.test/a${"/".repeat(inside)}B`;
      const key = serverKey(url + "/".repeat(trailing));
      expect(key).toBe(url.toLowerCase());
      expect(serverKey(key)).toBe(key);
    }
});

// 408a49ea0a, 5eb63c2603
test("resource order keeps text and files separate from views and each session ends on its own server", async () => {
  const view = (text: string) => ({
    type: "resource",
    resource: { uri: "ui://apps/card.html", mimeType: MCP_APP_MIME, text },
  });
  const blocks = [
    { type: "text", text: "intro" },
    view(" "),
    view("<main>one</main>"),
    { type: "resource", resource: { uri: "file:///readme.md", text: "notes" } },
    { type: "resource", resource: { uri: "file:///image.png", mimeType: "image/png", blob: "aGk=" } },
    view("<main>two</main>"),
  ];
  for (let i = 0; i < blocks.length; i++) {
    const content = [...blocks.slice(i), ...blocks.slice(0, i)];
    const id = `session-${i}`;
    const ended: (string | null)[] = [];
    const transport = new StreamableHTTPClientTransport(new URL("https://example.test/mcp"), {
      fetch: tolerantMcpFetch(async (_, init) => {
        if (init?.method === "DELETE") {
          ended.push(new Headers(init.headers).get("mcp-session-id"));
          return new Response(null, { status: 204 });
        }
        if (init?.method !== "POST") return new Response(null, { status: 405 });
        const request = JSON.parse(String(init.body));
        if (request.id === undefined) return new Response(null, { status: 202 });
        const result =
          request.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "files", version: "1" },
              }
            : { content };
        return Response.json({ jsonrpc: "2.0", id: request.id, result }, { headers: { "mcp-session-id": id } });
      }),
    });
    const session = await mcpSessionOver(transport);
    try {
      const result = await session.callTool("files", {});
      expect(result.content).toBe(i > 0 && i <= 3 ? "notes\nintro" : "intro\nnotes");
      expect(result.app?.html).toBe(i > 2 ? "<main>two</main>" : "<main>one</main>");
      expect(result.files).toEqual([{ name: "image.png", contentType: "image/png", base64: "aGk=" }]);
    } finally {
      await session.close();
    }
    await Bun.sleep(0);
    expect(ended).toEqual([id]);
  }
});
