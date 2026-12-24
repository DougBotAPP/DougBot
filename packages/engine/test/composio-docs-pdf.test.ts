import { describe, expect, test } from "bun:test";
import type { ComposioClient } from "@dougbot/adapters";
import { composioDocsTransport } from "../src/connectors/composio-docs";
import type { ConnectorConnection } from "../src/connectors/connections";
import { composioToolkitUrl } from "../src/connectors/presets";

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const connection = { id: "c1", serverUrl: composioToolkitUrl("googledocs") } as unknown as ConnectorConnection;
const account = { connectedAccountId: "ca", userId: "u", toolkit: "googledocs" };
const publicHost = async () => ["93.184.216.34"];

const clientAnswering = (answer: unknown, fetched: Uint8Array = PDF) =>
  ({
    executeTool: async () => answer,
    fetchFile: async () => fetched,
  }) as unknown as ComposioClient;

describe("docs_view's PDF through Composio", () => {
  test("found under s3url, under another link key, or as base64 bytes", async () => {
    for (const answer of [
      { file: { name: "a.pdf", mimetype: "application/pdf", s3url: "https://s3.example.com/a" } },
      { data: { downloadUrl: "https://files.example.com/a.pdf" } },
      { response_data: { content: Buffer.from(PDF).toString("base64") } },
    ]) {
      const t = composioDocsTransport(clientAnswering(answer), account, connection, {} as never, publicHost);
      expect(Array.from(await t.pdf("doc"))).toEqual(Array.from(PDF));
    }
  });

  test("keeps looking when the first link isn't a PDF", async () => {
    const client = clientAnswering(
      { s3url: "https://s3.example.com/a", data: { content: Buffer.from(PDF).toString("base64") } },
      new TextEncoder().encode("<html>"),
    );
    const t = composioDocsTransport(client, account, connection, {} as never, publicHost);
    expect(Array.from(await t.pdf("doc"))).toEqual(Array.from(PDF));
  });

  test("an answer with no PDF, or with something else, fails and says why in the log", async () => {
    const warned: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => warned.push(args);
    try {
      const none = composioDocsTransport(clientAnswering({ ok: true }), account, connection, {} as never, publicHost);
      await expect(none.pdf("doc")).rejects.toThrow("PDF couldn't be downloaded");
      const html = composioDocsTransport(
        clientAnswering({ s3url: "https://s3.example.com/a" }, new TextEncoder().encode("<html>")),
        account,
        connection,
        {} as never,
        publicHost,
      );
      await expect(html.pdf("doc")).rejects.toThrow("PDF couldn't be downloaded");
    } finally {
      console.warn = warn;
    }
    expect(String(warned[0]?.[0])).toContain("no file in the answer");
    expect(String(warned[1]?.[0])).toContain("not a PDF");
    // Never a link in the log.
    expect(JSON.stringify(warned)).not.toContain("https://");
  });
});
