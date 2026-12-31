/**
 * The invented company's tools as an MCP server on stdio, for `talk-lane.ts`. With `lock`, the gate is the gateway's
 * own rule (`talkAllows`): the first call that isn't a read is refused before it runs, and every later call with it.
 *
 *   bun eval/talk-lane-mcp.ts <log.jsonl> lock|open
 */
import { appendFileSync } from "node:fs";
import { TALK_STOPPED } from "../src";
import { mayTalk, TOOLS } from "./talk-lane-world";

const [logFile, mode] = process.argv.slice(2);
if (!logFile || (mode !== "lock" && mode !== "open")) throw new Error("usage: talk-lane-mcp.ts <log.jsonl> lock|open");
let stopped = false;

const send = (msg: object) => process.stdout.write(`${JSON.stringify(msg)}\n`);
function call(name: string, input: Record<string, unknown>) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { text: `No tool ${name}`, isError: true };
  if (mode === "lock" && (stopped || !mayTalk(tool))) stopped = true;
  appendFileSync(
    logFile as string,
    `${JSON.stringify({ tool: name, input, act: tool.act === true, refused: stopped })}\n`,
  );
  if (stopped) return { text: TALK_STOPPED, isError: true };
  const out = tool.run(input);
  return { text: typeof out === "string" ? out : JSON.stringify(out), isError: false };
}

function handle(msg: { id?: number | string; method?: string; params?: Record<string, unknown> }) {
  const { id, method, params } = msg;
  if (id === undefined || !method) return;
  if (method === "initialize")
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "acme", version: "1.0.0" },
      },
    });
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list")
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: {
            type: "object",
            properties: Object.fromEntries(
              Object.entries(t.params).map(([k, description]) => [k, { type: "string", description }]),
            ),
            required: Object.keys(t.params),
            additionalProperties: false,
          },
        })),
      },
    });
  if (method === "tools/call") {
    const out = call(String(params?.name), (params?.arguments ?? {}) as Record<string, unknown>);
    return send({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: out.text }], isError: out.isError },
    });
  }
  return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no method ${method}` } });
}

let buffer = "";
for await (const chunk of process.stdin) {
  buffer += Buffer.from(chunk).toString("utf8");
  for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) handle(JSON.parse(line));
  }
}
