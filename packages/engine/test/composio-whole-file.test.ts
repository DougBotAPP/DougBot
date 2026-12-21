import { describe, expect, test } from "bun:test";
import type { ComposioClient } from "@dougbot/adapters";
import { composioServiceOf, composioSession } from "../src/connectors/composio";
import { composioToolkitUrl } from "../src/connectors/presets";

const service = composioServiceOf(composioToolkitUrl("googledrive"));

const clientWith = (mimeType: string | null) => {
  const ran: string[] = [];
  const client = {
    async executeTool(slug: string) {
      ran.push(slug);
      if (slug === "GOOGLEDRIVE_GET_FILE_METADATA") {
        if (mimeType === null) throw new Error("no access");
        return { id: "f1", mimeType };
      }
      return { ok: true };
    },
    async listTools() {
      return [];
    },
  } as unknown as ComposioClient;
  return { client, ran };
};

const account = { connectedAccountId: "ca", userId: "u", toolkit: "googledrive" };

describe("a Google Docs, Sheets or Slides file is never overwritten whole through the Drive", () => {
  test("refused for a Google Doc, made for any other file, and refused when the type can't be read", async () => {
    if (!service) throw new Error("no Drive way");
    for (const [type, refused] of [
      ["application/vnd.google-apps.document", true],
      ["application/vnd.google-apps.presentation", true],
      ["text/plain", false],
      ["", true],
      [null, true],
    ] as const) {
      const { client, ran } = clientWith(type);
      const out = await composioSession(client, service, account).callTool("upload_update_file", {
        fileId: "f1",
        file_to_upload: { name: "a.txt" },
      });
      expect(out.isError).toBe(refused);
      expect(ran.includes("GOOGLEDRIVE_UPLOAD_UPDATE_FILE")).toBe(!refused);
    }
  });

  test("other Drive actions are made without looking", async () => {
    if (!service) throw new Error("no Drive way");
    const { client, ran } = clientWith("application/vnd.google-apps.document");
    await composioSession(client, service, account).callTool("find_file", { q: "x" });
    expect(ran).toEqual(["GOOGLEDRIVE_FIND_FILE"]);
  });
});
