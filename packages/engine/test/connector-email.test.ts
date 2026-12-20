import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  type CustomDeps,
  connectCustomServer,
  createConnectorToolSource,
  createToolGateway,
  getApproval,
  mcpSessionOver,
  saveCustomTools,
} from "../src";
import { connectorEmail, uploadedFile } from "../src/connector-email";
import { type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

/**
 * An email a connected app sends shows as an email, with its files (docs/adr/doug-0131-editable-approval-drafts.md,
 * addendum 2026-12-20).
 */

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

const acme = { connector: "custom:1", label: "Acme Mail", toolPrefix: "acme", account: null };
const read = (tool: string, params: Record<string, unknown>) => connectorEmail({ tool, params }, acme);

describe("an email read from a connected app's call", () => {
  test("its HTML as the words the recipient reads, its people, its files with their sizes", () => {
    const email = read("acme_send-email", {
      from: "Acme <billing@acme.com>",
      to: ["Ana <ana@example.com>", "bo@example.com"],
      cc: "carla@example.com, dan@example.com",
      replyTo: ["help@acme.com"],
      subject: "Invoice 7",
      html: "<p>Hi <b>Ana</b>,</p><p>The invoice is attached.</p>",
      text: "something else",
      scheduledAt: "in 1 hour",
      attachments: [
        { filename: "invoice.pdf", contentType: "application/pdf", content: Buffer.alloc(1000).toString("base64") },
        { path: "https://files.example.com/terms.docx?sig=1" },
        { fileId: "up_1" },
      ],
    });
    expect(email).toMatchObject({
      verb: "send",
      provider: "Acme Mail",
      from: "Acme <billing@acme.com>",
      to: ["Ana <ana@example.com>", "bo@example.com"],
      cc: ["carla@example.com", "dan@example.com"],
      replyTo: ["help@acme.com"],
      subject: "Invoice 7",
      scheduledAt: "in 1 hour",
    });
    expect(email?.body).toContain("The invoice is attached.");
    expect(email?.body).not.toContain("<");
    expect(email?.files).toEqual([
      { name: "invoice.pdf", contentType: "application/pdf", bytes: 1000, artifactId: null },
      { name: "terms.docx", contentType: null, bytes: null, artifactId: null },
      { name: "", contentType: null, bytes: null, artifactId: null, ref: "up_1" },
    ]);
  });

  test("through a tool that runs another by name", () => {
    const wrapped = read("acme_execute", {
      name: "GMAIL_SEND_EMAIL",
      arguments: { recipient_email: "ana@example.com", subject: "Hi", body: "<p>Hello</p>", is_html: true },
    });
    expect(wrapped).toMatchObject({ to: ["ana@example.com"], subject: "Hi", body: "Hello", files: [] });
  });

  test("a chat message, a message with no address and a call that sends nothing are no email", () => {
    expect(read("acme_send_message", { to: "#sales", text: "Hi", subject: "x" })).toBeNull();
    expect(read("acme_send_message", { to: "ana@example.com", text: "Hi" })).toBeNull();
    expect(read("acme_list_emails", { to: "ana@example.com", subject: "Hi", body: "x" })).toBeNull();
  });
});

test("an upload's answer names its file, and only the one asked for", () => {
  const list = JSON.stringify({
    data: [
      { fileId: "up_1", filename: "a.pdf", contentType: "application/pdf", sizeBytes: 10 },
      { fileId: "up_2", filename: "b.png", contentType: "image/png", sizeBytes: 20 },
    ],
  });
  expect(uploadedFile(list, "up_2")).toEqual({ name: "b.png", contentType: "image/png", bytes: 20 });
  // Cut short, with two names in it: neither is said to be its.
  expect(uploadedFile(`${list.slice(0, -4)}`, "up_2")).toBeNull();
  expect(uploadedFile('{"fileId":"up_1","form":{"fileName":"a.pdf"', "up_1")).toEqual({ name: "a.pdf" });
  expect(uploadedFile('{"fileId":"up_3","status":"ready"}', "up_3")).toBeNull();
});

test("a request from a server by address carries the email, its file named by the run's own upload there", async () => {
  f = await setup();
  const fx = f;
  const custom: CustomDeps = {
    db: fx.db,
    keyWrappers: [fx.keyWrapper],
    publicUrl: "https://chat.example.com",
    resolveHost: async () => ["93.184.216.34"],
    connect: async () => {
      const server = new McpServer({ name: "acme", version: "1" });
      server.registerTool(
        "send-email",
        {
          description: "Send an email",
          inputSchema: {
            to: z.array(z.string()),
            subject: z.string(),
            html: z.string(),
            attachments: z.array(z.object({ fileId: z.string() })).optional(),
          },
        },
        async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
      );
      const [client, end] = InMemoryTransport.createLinkedPair();
      await server.connect(end);
      return mcpSessionOver(client);
    },
  };
  const started = await connectCustomServer(custom, fx.owner.id, fx.org.id, {
    serverUrl: "https://mcp.acme.com/mcp",
    apiKey: "fake-fixture-key",
    label: "Acme",
  });
  if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
  await saveCustomTools(custom, fx.owner.id, fx.org.id, started.server.id, {
    label: "Acme",
    tools: [{ name: "send-email", access: "approval", label: "Send email", confirmed: true }],
  });
  const tools = createToolGateway({ sources: [createConnectorToolSource(custom)] });
  const ctx = await runContext(fx);
  const asked = await tools.invoke(ctx, {
    toolUseId: "tu_1",
    name: "acme_send-email",
    input: {
      to: ["ana@example.com"],
      subject: "Invoice 7",
      html: "<p>The invoice is attached.</p>",
      attachments: [{ fileId: "up_1" }, { fileId: "up_2" }],
      why: "Ana asked for her invoice, and this email sends it to her.",
    },
  });
  if (asked.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(asked)}`);
  const said = (seq: number, serverId: string | null, filename: string, fileId: string) => ({
    orgId: fx.org.id,
    runId: ctx.runId,
    seq,
    kind: "tool_result" as const,
    data: {
      name: "upload",
      content: JSON.stringify({ fileId, filename, contentType: "application/pdf", sizeBytes: 2048 }),
      data: { serverId },
    },
  });
  await fx.db.insert(schema.agentRunSteps).values([
    said(900, asked.approval.connectionId, "invoice-7.pdf", "up_1"),
    // Another tool's words don't name this service's file.
    said(901, null, "forged.pdf", "up_2"),
  ]);
  const email = (await getApproval(fx.db, fx.owner.id, fx.org.id, asked.approval.id)).email;
  expect(email).toMatchObject({ verb: "send", to: ["ana@example.com"], subject: "Invoice 7" });
  expect(email?.files).toEqual([
    { name: "invoice-7.pdf", contentType: "application/pdf", bytes: 2048, artifactId: null },
    { name: "", contentType: null, bytes: null, artifactId: null },
  ]);
});
