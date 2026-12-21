import { afterEach, describe, expect, test } from "bun:test";
import { type ComposioClient, createFakeComposioClient } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import {
  CONNECTOR_ALL,
  completeOAuth,
  composioToolkitUrl,
  createComposioDocsToolSource,
  createNativeConnectorToolSource,
  forgetDocsAccounts,
  grantScopes,
  startOAuth,
  type ToolDefinition,
  type ToolSource,
} from "../src";
import { forgetDocReadings } from "../src/connectors/native/google/doc-readings";
import {
  type DocOperation,
  inverseOf,
  layoutWords,
  previewOf,
  type RawDocument,
  readDocument,
  requestsFor,
  resolveOperations,
} from "../src/connectors/native/google/docs-plan";
import { type Fixture, setup } from "./fixtures";
import { applyStyled, fakeDoc, styledDoc } from "./google-docs-fixtures";
import { runContext } from "./mail-fixtures";

/**
 * How a Google Doc is laid out, for an agent that only reads its text (docs/adr/doug-0219-google-docs-edits.md, 12): the
 * reading says it, an edit can set it, undoing puts it back, and `docs_view` shows the pages.
 */

const LETTER = ["Prezados,", "Segue a proposta.", "Ficamos à disposição."];
const plain = (texts: string[]) => styledDoc(texts.map((text) => ({ text })));

/** Edits and undoes a document as Google would: its paragraphs' text, alignment and spaces after each. */
function edit(doc: RawDocument, operations: DocOperation[]) {
  const model = readDocument(doc);
  const changes = resolveOperations(model, operations);
  const after = applyStyled(doc, requestsFor(changes, model.tabId), "rev-2");
  const back = inverseOf(changes);
  const undone = applyStyled(after, requestsFor(back, model.tabId), "rev-3");
  return { model, changes, after, undone, preview: previewOf(model, changes, model.tabId) };
}
const looks = (doc: RawDocument) =>
  readDocument(doc).paragraphs.map((p) => [p.text, p.spacing.alignment, p.spacing.before, p.spacing.after]);
const content = (doc: RawDocument) => doc.tabs?.[0]?.documentTab?.body?.content;

describe("a document's layout, read", () => {
  test("a paragraph's spacing is its own, else its named style's, else the normal text's", () => {
    const doc = styledDoc([
      { text: "Título", style: { namedStyleType: "HEADING_1" } },
      { text: "Corpo" },
      { text: "Fim", style: { alignment: "END", spaceAbove: { magnitude: 24, unit: "PT" } } },
    ]);
    expect(readDocument(doc).paragraphs.map((p) => p.spacing)).toEqual([
      { alignment: "START", before: 20, after: 6, line: 115 },
      { alignment: "START", before: 0, after: 0, line: 115 },
      { alignment: "END", before: 24, after: 0, line: 115 },
    ]);
  });

  test("it says how the blocks are kept apart: by nothing, by empty lines or by space", () => {
    expect(layoutWords(readDocument(plain(LETTER)))).toContain("kept apart by nothing");
    expect(layoutWords(readDocument(plain(["Oi", "", "Texto", "", "Tchau"])))).toContain("by empty lines (2)");
    const spaced = { spaceBelow: { magnitude: 10, unit: "PT" } };
    expect(layoutWords(readDocument(styledDoc(["a", "b", "c"].map((text) => ({ text, style: spaced })))))).toContain(
      "by the space around paragraphs, with no empty lines",
    );
  });

  test("a last empty line, where text at the end would stand against the paragraph above, is told", () => {
    expect(layoutWords(readDocument(plain([...LETTER, ""])))).toContain(
      "text inserted at the end takes that line, right under paragraph 3 with nothing between them",
    );
    expect(layoutWords(readDocument(plain([""])))).toContain("empty");
    // Without named styles (an older reading) it still reads.
    expect(layoutWords(readDocument(fakeDoc(LETTER)))).toContain("line spacing 100%");
  });
});

describe("alignment and space, set and undone", () => {
  test("format sets them on the paragraphs the excerpt touches and nothing else, and undo puts back what each had", () => {
    const doc = styledDoc([
      { text: "Corpo" },
      { text: "Atenciosamente,", style: { spaceAbove: { magnitude: 6, unit: "PT" } } },
      { text: "André" },
    ]);
    const { after, undone, preview } = edit(doc, [
      { type: "format", find: "Atenciosamente,", alignment: "END", space_before: 24 },
    ]);
    expect(looks(after)).toEqual([
      ["Corpo", "START", 0, 0],
      ["Atenciosamente,", "END", 24, 0],
      ["André", "START", 0, 0],
    ]);
    expect(preview[0]?.format).toEqual({ alignment: "END", spaceBefore: 24 });
    // Its own space goes back to 6 pt, and the alignment it never set is inherited again, not written.
    expect(content(undone)).toEqual(content(doc));
  });

  test("a signature goes in apart from the text in one edit, and undoing it leaves the last paragraph as it was", () => {
    for (const texts of [LETTER, [...LETTER, ""]]) {
      const doc = plain(texts);
      const { after, undone, changes } = edit(doc, [
        { type: "insert_text", text: "Atenciosamente,\nAndré Maia", space_before: 24, alignment: "END" },
      ]);
      expect(looks(after)).toEqual([
        ...LETTER.map((t) => [t, "START", 0, 0]),
        ["Atenciosamente,", "END", 24, 0],
        ["André Maia", "END", 0, 0],
      ]);
      expect(changes).toHaveLength(1);
      expect(content(undone)).toEqual(content(doc));
    }
  });

  test("a block in the middle styles only its own paragraphs, with its empty lines left alone", () => {
    const doc = plain(LETTER);
    const { after, undone } = edit(doc, [
      { type: "insert_text", after: "Segue a proposta.", text: "\n\nPrazo\n30 dias", space_after: 12 },
    ]);
    expect(looks(after)).toEqual([
      ["Prezados,", "START", 0, 0],
      ["Segue a proposta.", "START", 0, 0],
      ["", "START", 0, 0],
      ["Prazo", "START", 0, 0],
      ["30 dias", "START", 0, 12],
      ["Ficamos à disposição.", "START", 0, 0],
    ]);
    expect(content(undone)).toEqual(content(doc));
  });

  test("text at the end with no anchor starts its own paragraph, unless it goes on with the last line", () => {
    const at = (text: string) => looks(edit(plain(["Fim."]), [{ type: "insert_text", text }]).after).map(([t]) => t);
    expect(at("Atenciosamente,")).toEqual(["Fim.", "Atenciosamente,"]);
    expect(at("\n\nAtenciosamente,")).toEqual(["Fim.", "", "Atenciosamente,"]);
    expect(at(" Mais.")).toEqual(["Fim. Mais."]);
  });

  test("a piece of a line has no paragraph to align, and a space is a number of points", () => {
    const model = readDocument(plain(LETTER));
    const refused = (op: DocOperation) => expect(() => resolveOperations(model, [op]));
    refused({ type: "insert_text", after: "Segue a proposta", text: " nova", alignment: "CENTER" }).toThrow(
      "adds no paragraph of its own",
    );
    refused({ type: "format", find: "Prezados", space_before: 900 }).toThrow("from 0 to 144");
    refused({ type: "format", find: "Prezados", alignment: "LEFT" as never }).toThrow("alignment is one of");
  });
});

// ── The tools, both ways to Google ───────────────────────────────────────────

let f: Fixture;
afterEach(async () => {
  forgetDocsAccounts();
  forgetDocReadings();
  await f?.close();
});

const DOC_ID = "1DocAbcdefghij";
const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF");

/** One document with its styles, changed only through a pinned batch, and its PDF. */
function google(doc: RawDocument) {
  const state = { doc, revision: 1, pdf: PDF as Uint8Array<ArrayBuffer> };
  const batch = (requests: Record<string, unknown>[], pin?: string) => {
    if (pin !== state.doc.revisionId) throw new Error("stale");
    state.revision += 1;
    state.doc = applyStyled(state.doc, requests, `rev-${state.revision}`);
    return { documentId: DOC_ID, replies: [], writeControl: { requiredRevisionId: state.doc.revisionId } };
  };
  return { state, batch };
}
type Google = ReturnType<typeof google>;

async function composioWay(g: Google): Promise<ToolSource> {
  const client: ComposioClient = {
    ...createFakeComposioClient().client,
    fetchFile: async () => g.state.pdf,
    executeTool: async (slug, _account, args) => {
      if (slug === "GOOGLEDOCS_GET_DOCUMENT_BY_ID") return g.state.doc;
      if (slug === "GOOGLEDOCS_EXPORT_DOCUMENT_AS_PDF") {
        expect(args).toEqual({ file_id: DOC_ID });
        return {
          file_id: DOC_ID,
          download_url: { name: "x.pdf", mimetype: "application/pdf", s3url: "https://files.example/x.pdf" },
        };
      }
      const control = args.write_control as { requiredRevisionId?: string };
      return g.batch(args.requests as Record<string, unknown>[], control.requiredRevisionId);
    },
  };
  const id = crypto.randomUUID();
  await f.db.insert(schema.connectorConnections).values({
    id,
    orgId: f.org.id,
    connector: `custom:${id}`,
    label: "Google Docs",
    serverUrl: composioToolkitUrl("googledocs"),
    authType: "oauth",
    toolPrefix: "gdocs",
    accountLabel: "ana@acme.com",
    composioAccountId: "ca_1",
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: id, scope: CONNECTOR_ALL }]);
  return createComposioDocsToolSource({ composio: { client }, resolveHost: async () => ["93.184.216.34"] });
}

async function nativeWay(g: Google): Promise<ToolSource> {
  const scope = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive";
  const http = (async (given: string | URL, init?: RequestInit) => {
    const url = String(given);
    if (url.startsWith("https://oauth2.googleapis.com/token"))
      return Response.json({ access_token: "ya29.x", refresh_token: "1//r", expires_in: 3600, scope });
    if (url.startsWith("https://www.googleapis.com/oauth2/v2/userinfo"))
      return Response.json({ id: "sub-ana", email: "ana@acme.com" });
    if (url === `https://www.googleapis.com/drive/v3/files/${DOC_ID}/export?mimeType=application%2Fpdf`)
      return new Response(g.state.pdf);
    if (!url.includes(":batchUpdate")) return Response.json(g.state.doc);
    const body = JSON.parse(String(init?.body));
    return Response.json(g.batch(body.requests, body.writeControl.requiredRevisionId));
  }) as unknown as typeof fetch;
  const deps = {
    db: f.db,
    keyWrappers: [f.keyWrapper],
    publicUrl: "https://chat.example.com",
    oauthApps: { "google-workspace": { clientId: "id", clientSecret: "secret", bundles: ["drive"] } },
    http,
  } as Parameters<typeof startOAuth>[0];
  const started = await startOAuth(deps, f.owner.id, f.org.id, "google-workspace", {
    returnTo: "/settings/connectors",
    bundles: ["drive"],
  });
  const state = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
  const { connection } = await completeOAuth(deps, { id: f.owner.id }, { state, code: "code-1" });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: CONNECTOR_ALL }]);
  return createNativeConnectorToolSource(deps);
}

for (const [way, connect] of [
  ["Composio", composioWay],
  ["the native connection", nativeWay],
] as const) {
  describe(`through ${way}`, () => {
    async function tools(g: Google) {
      f = await setup();
      const source = await connect(g);
      const ctx = await runContext(f);
      const all = await source.tools(ctx);
      return { ctx, tool: (verb: string) => all.find((t) => t.name.endsWith(verb)) as ToolDefinition };
    }

    test("a signature asked in a document with no empty lines comes out apart, and undo puts it back", async () => {
      const g = google(
        styledDoc(
          [...LETTER, ""].map((text) => ({ text })),
          "rev-1",
          undefined,
          { documentId: DOC_ID },
        ),
      );
      const { ctx, tool } = await tools(g);
      const read = await tool("docs_read").execute({ document: DOC_ID }, ctx);
      expect(read.content).toContain("[4] 51–52 (empty line)");
      expect(read.content).toContain("needs an empty line before it, or space_before");
      const approved = { ...ctx, approved: true };
      const before = structuredClone(content(g.state.doc));
      const done = await tool("docs_edit").execute(
        {
          document: DOC_ID,
          revision_id: "rev-1",
          operations: [{ type: "insert_text", text: "Atenciosamente,\nAndré Maia", space_before: 24 }],
        },
        approved,
      );
      expect(done.isError).toBeFalsy();
      const again = await tool("docs_read").execute({ document: DOC_ID }, ctx);
      expect(again.content).toContain("{24pt before} Atenciosamente,");
      expect(looks(g.state.doc).slice(-2)).toEqual([
        ["Atenciosamente,", "START", 24, 0],
        ["André Maia", "START", 0, 0],
      ]);
      const undone = await tool("docs_undo").execute({ edit_id: done.data?.editId }, approved);
      expect(undone.isError).toBeFalsy();
      expect(content(g.state.doc)).toEqual(before);
    });

    test("docs_view shows the pages as a PDF, as outside content, and never asks", async () => {
      const g = google(styledDoc([{ text: "Oi" }], "rev-1", undefined, { documentId: DOC_ID }));
      const { ctx, tool } = await tools(g);
      const view = tool("docs_view");
      expect(view.sensitive).toBeFalsy();
      expect(view.external).toBe(true);
      const out = await view.execute({ document: DOC_ID }, ctx);
      expect(out.isError).toBeFalsy();
      expect(out.images).toEqual([
        { mediaType: "application/pdf", data: Buffer.from(PDF).toString("base64"), pages: 1, name: "Plano.pdf" },
      ]);
      expect(out.data).toMatchObject({ documentId: DOC_ID, pages: 1 });
      // Whatever isn't a PDF is told, never shown as pages.
      g.state.pdf = new TextEncoder().encode("<html>sign in</html>");
      const odd = await view.execute({ document: DOC_ID }, ctx);
      expect(odd.images).toBeUndefined();
      expect(odd.content).toContain("docs_read");
      expect(odd.content).not.toContain("sign in");
    });
  });
}
