/**
 * One side's `web_fetch` as an MCP server on stdio, for `web-fetch.ts --cli`: a coding CLI signed in with its own
 * account (Claude Code, Codex, Antigravity) gets this tool alone, and every call and what it returned goes to a log
 * the benchmark reads back (calls, characters, whether the fact came from the page).
 *
 *   bun eval/web-fetch-mcp.ts <web-tools module> <log.jsonl>
 */
import { appendFileSync } from "node:fs";
import type { ToolContext, ToolSource } from "../src/tools/types";

const [modulePath, logFile] = process.argv.slice(2);
if (!modulePath || !logFile) throw new Error("usage: web-fetch-mcp.ts <web-tools module> <log.jsonl>");

const mod = (await import(modulePath)) as { createWebToolSource: (deps?: object) => ToolSource };
// One org per server: a CLI's run is one process, so the kept pages last the run and no longer.
const ctx = { orgId: `eval-cli-${crypto.randomUUID()}`, agentId: "eval", runId: "eval" } as unknown as ToolContext;
const tool = (await mod.createWebToolSource({}).tools(ctx)).find((t) => t.name === "web_fetch");
if (!tool) throw new Error("no web_fetch in that module");

const send = (msg: object) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function handle(msg: { id?: number | string; method?: string; params?: Record<string, unknown> }) {
  const { id, method, params } = msg;
  if (id === undefined || !method) return; // a notification
  switch (method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "web", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: tool?.name,
              description: tool?.description,
              inputSchema: tool?.inputSchema,
              annotations: { readOnlyHint: true, openWorldHint: true },
            },
          ],
        },
      });
    case "tools/call": {
      const args = (params?.arguments ?? {}) as Record<string, unknown>;
      const out = await tool?.execute(args, ctx);
      const content = out?.content ?? "";
      appendFileSync(logFile as string, `${JSON.stringify({ args, content, isError: Boolean(out?.isError) })}\n`);
      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: content }], isError: out?.isError },
      });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no method ${method}` } });
  }
}

let buffer = "";
for await (const chunk of process.stdin) {
  buffer += Buffer.from(chunk).toString("utf8");
  for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) void handle(JSON.parse(line)).catch((err) => process.stderr.write(`${(err as Error).message}\n`));
  }
}
