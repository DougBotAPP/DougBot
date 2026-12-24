import { describe, expect, test } from "bun:test";
import type { ComposioAccount } from "@dougbot/adapters";
import {
  checkDocsImage,
  composioImageLink,
  docsImageLink,
  helperTitle,
  LINK_SECONDS,
} from "../src/connectors/google-docs-image";
import { png } from "./composio-docs-fixtures";

const file = (bytes: Uint8Array, name = "hero.png") => ({ name, contentType: "image/png", bytes });
const account: ComposioAccount = { connectedAccountId: "ca_1", userId: "u_1", toolkit: "googledocs" };
const LINK = "https://temp.example.com/files/a.png?X-Amz-Expires=3600&X-Amz-Signature=abc";

/** Composio's answer as it came on a real account (21 Dec 2026): the requests it sent, the picture's link in one. */
function composio(uri: unknown = LINK) {
  const uploads: unknown[] = [];
  const calls: { slug: string; args: Record<string, unknown> }[] = [];
  return {
    uploads,
    calls,
    client: {
      uploadFile: async (input: unknown) => {
        uploads.push(input);
        return "key-1";
      },
      executeTool: async (slug: string, _account: ComposioAccount, args: Record<string, unknown>) => {
        calls.push({ slug, args });
        return {
          documentId: "helper-1",
          request_data: [{ insertText: { text: "\n" } }, { insertInlineImage: { location: { index: 2 }, uri } }],
        };
      },
    },
  };
}

describe("a picture Google Docs takes", () => {
  test("its type and size come from its bytes", () => {
    expect(checkDocsImage(file(png(640, 360)))).toEqual({ contentType: "image/png", width: 640, height: 360 });
  });

  test("exactly 25 megapixels goes, one row more doesn't", () => {
    expect(checkDocsImage(file(png(5000, 5000))).width).toBe(5000);
    expect(() => checkDocsImage(file(png(5000, 5001)))).toThrow("25 megapixels");
  });

  test("another kind of file under a picture's name, and 50 MB, are refused", () => {
    expect(() => checkDocsImage(file(new TextEncoder().encode("<svg/>")))).toThrow("PNG, JPEG or GIF");
    expect(() => checkDocsImage(file(png(10, 10, 50 * 1024 * 1024)))).toThrow("50 MB");
  });
});

describe("the link Google fetches it from", () => {
  test("a server the internet reaches uses its own short link, and nothing goes to Composio", async () => {
    let asked = 0;
    const own = async (seconds: number) => {
      asked = seconds;
      return "https://chat.example.com/api/connector-media/x.y";
    };
    const link = await docsImageLink(own, async () => {
      throw new Error("not needed");
    });
    expect(link).toEqual({ url: "https://chat.example.com/api/connector-media/x.y", helperId: null });
    expect(asked).toBe(LINK_SECONDS);
  });

  test("any other uses Composio's, and says which document it left", async () => {
    const c = composio();
    const link = await docsImageLink(
      async () => null,
      () => composioImageLink(c.client, account, file(png(640, 360)), { locale: "pt-BR" }),
    );
    expect(link).toEqual({ url: LINK, helperId: "helper-1" });
    expect(c.uploads).toEqual([
      {
        toolkit: "googledocs",
        slug: "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN",
        filename: "picture.png",
        contentType: "image/png",
      },
    ]);
    expect(c.calls[0]?.args).toMatchObject({
      title: "DougBot: imagem temporária (pode apagar)",
      image_assets: [{ name: "picture.png", file: { name: "picture.png", mimetype: "image/png", s3key: "key-1" } }],
    });
  });

  test("the document it leaves says it can be deleted, in the person's language", () => {
    expect(helperTitle("pt-BR")).toContain("pode apagar");
    expect(helperTitle("en")).toContain("can be deleted");
    expect(helperTitle()).toContain("can be deleted");
  });

  test("a server the internet reaches never leaves a document, even when its own link is no use", async () => {
    let helped = false;
    const own = async () => `https://chat.example.com/${"a".repeat(2048)}`;
    const help = async () => {
      helped = true;
      return { url: LINK, helperId: "helper-1" };
    };
    await expect(docsImageLink(own, help)).rejects.toThrow("isn't one Google takes");
    expect(helped).toBe(false);
  });

  test("no link, one that isn't https or one too long for Google: refused", async () => {
    for (const uri of [null, "http://temp.example.com/a.png", `https://temp.example.com/${"a".repeat(2048)}`]) {
      await expect(composioImageLink(composio(uri).client, account, file(png(1, 1)))).rejects.toThrow("no link");
    }
    await expect(docsImageLink(async () => null, null)).rejects.toThrow("the internet doesn't reach it");
  });

  test("a file Google wouldn't take never leaves", async () => {
    const c = composio();
    await expect(composioImageLink(c.client, account, file(new Uint8Array([1, 2, 3])))).rejects.toThrow();
    expect(c.uploads).toEqual([]);
    expect(c.calls).toEqual([]);
  });
});
