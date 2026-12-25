import { afterEach, describe, expect, test } from "bun:test";
import { type ComposioTool, createFakeComposioClient } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import {
  acceptCustomSuggestion,
  CONNECTOR_ALL,
  type CustomDeps,
  composioMcpTool,
  createComposioDocsToolSource,
  createConnectorToolSource,
  createToolGateway,
  forgetDocsAccounts,
  grantScopes,
  mcpPreset,
  postPersonMessage,
  syncCustomTools,
  type ToolContext,
  withComposio,
} from "../src";
import { approvedGoogleFileEdit, googleFileEditRule } from "../src/approval-rules";
import { forgetDocReadings } from "../src/connectors/native/google/doc-readings";
import { type RawDocument, readDocument } from "../src/connectors/native/google/docs-plan";
import { composioDocsMock, connectDocs, DOC_ID, LINK } from "./composio-docs-fixtures";
import { type Fixture, setup } from "./fixtures";
import { fakeDoc } from "./google-docs-fixtures";

let f: Fixture;
afterEach(async () => {
  forgetDocsAccounts();
  forgetDocReadings();
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

const way = mcpPreset("google-docs")?.composio;
if (!way) throw new Error("no Google Docs entry");

const GONE = [
  "GOOGLEDOCS_INSERT_TEXT_ACTION",
  "GOOGLEDOCS_REPLACE_ALL_TEXT",
  "GOOGLEDOCS_UPDATE_DOCUMENT_SECTION_MARKDOWN",
  "GOOGLEDOCS_INSERT_INLINE_IMAGE",
  "GOOGLEDOCS_DELETE_CONTENT_RANGE",
];

// The fields of the two actions as Composio lists them for Google Docs.
const FIELDS: Record<string, { properties: Record<string, unknown>; required: string[] }> = {
  GOOGLEDOCS_CREATE_TAB: {
    properties: {
      document_id: { type: "string" },
      tab_properties: {
        type: "object",
        properties: { title: { type: "string" }, index: { type: "integer" }, parentTabId: { type: "string" } },
      },
    },
    required: ["document_id"],
  },
  GOOGLEDOCS_CREATE_AND_POPULATE_TABLE: {
    properties: {
      documentId: { type: "string" },
      rows: { type: "integer" },
      columns: { type: "integer" },
      cellData: { type: "array", items: { type: "array", items: { type: "string" } } },
      index: { type: "integer" },
      insertAtEndOfSegment: { type: "boolean" },
      segmentId: { type: "string" },
      tabId: { type: "string" },
    },
    required: ["documentId", "rows", "columns", "cellData"],
  },
};

const tool = (slug: string, tags: string[] = []): ComposioTool => ({
  slug,
  description: `${slug} (fake)`,
  inputSchema: FIELDS[slug]
    ? { type: "object", ...FIELDS[slug] }
    : { type: "object", properties: { document_id: { type: "string" } } },
  tags,
});

async function runOf(fx: Fixture): Promise<ToolContext> {
  const msg = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
    body: "acrescenta uma tabela no documento",
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: fx.db,
    orgId: fx.org.id,
    agentId: fx.agent.id,
    runId: run.id,
    channelId: fx.general.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
  };
}

describe("creating a table and creating a tab in a Google Doc", () => {
  test("the preset keeps both, asks for both, and asks to rewrite a document, and leaves out the five that write a passage", () => {
    expect(way.actions).toContain("GOOGLEDOCS_CREATE_AND_POPULATE_TABLE");
    expect(way.actions).toContain("GOOGLEDOCS_CREATE_TAB");
    expect(way.ask).toEqual([
      "GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN",
      "GOOGLEDOCS_CREATE_AND_POPULATE_TABLE",
      "GOOGLEDOCS_CREATE_TAB",
    ]);
    for (const slug of GONE) expect(way.actions).not.toContain(slug);
    // Asking holds whatever Composio says of the action.
    for (const slug of ["GOOGLEDOCS_CREATE_AND_POPULATE_TABLE", "GOOGLEDOCS_CREATE_TAB"]) {
      expect([slug, composioMcpTool(way, tool(slug, ["readOnlyHint"])).destructiveHint]).toEqual([slug, true]);
    }
    expect(composioMcpTool(way, tool("GOOGLEDOCS_SEARCH_DOCUMENTS", ["readOnlyHint"])).destructiveHint).toBeNull();
  });

  test("the agent sees both and each one waits on a card: not even a rule for the whole file lets it through", async () => {
    f = await setup();
    const fake = createFakeComposioClient();
    fake.addTools(
      "googledocs",
      way.version,
      way.actions.map((a) => tool(a, a.includes("GET") || a.includes("SEARCH") ? ["readOnlyHint"] : [])),
    );
    const composio = { client: fake.client };
    const deps: CustomDeps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://chat.example.com",
      resolveHost: async () => ["93.184.216.34"],
      connect: withComposio(async () => {
        throw new Error("no MCP server in this test");
      }, composio),
      composio,
      composioPollMs: 0,
    };
    const connection = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    await syncCustomTools(deps, connection);
    await acceptCustomSuggestion(deps, f.owner.id, f.org.id, connection.id);
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: CONNECTOR_ALL }]);
    const gateway = createToolGateway({ sources: [createConnectorToolSource({ ...deps, artifacts: f.artifactDeps })] });
    const ctx = await runOf(f);
    const names = (await gateway.list(ctx)).map((t) => t.name);
    expect(names).toContain("google_docs_create_tab");
    expect(names).toContain("google_docs_create_and_populate_table");
    for (const slug of GONE)
      expect(names).not.toContain(`google_docs_${slug.slice("GOOGLEDOCS_".length).toLowerCase()}`);

    // "Always approve in this file" of the document: the rule docs_edit uses.
    const rule = await googleFileEditRule(f.db, f.org.id, f.owner.id, f.general.id, "document", DOC_ID, true);
    expect(rule.enabled).toBe(true);
    // The rule resolves for docs_edit's own card, and for no other tool.
    const target = { kind: "google_doc", url: LINK };
    expect(await approvedGoogleFileEdit(f.db, f.org.id, "docs_edit", target)).toBeTruthy();
    expect(await approvedGoogleFileEdit(f.db, f.org.id, "create_tab", target)).toBeNull();
    expect(await approvedGoogleFileEdit(f.db, f.org.id, "create_and_populate_table", target)).toBeNull();

    const why = "A Ana pediu uma aba de resumo e a tabela de preços neste documento.";
    const cards: Record<string, { title: string; detail: string; approveAlways: unknown }> = {};
    for (const [name, input] of [
      ["google_docs_create_tab", { document_id: DOC_ID, tab_properties: { title: "Resumo" }, why }],
      [
        "google_docs_create_and_populate_table",
        {
          documentId: DOC_ID,
          rows: 2,
          columns: 2,
          cellData: [
            ["Plano", "Preço"],
            ["Básico", "R$ 10 mil"],
          ],
          why,
        },
      ],
    ] as const) {
      const before = fake.state.executions.length;
      const out = await gateway.invoke(ctx, { toolUseId: `call-${name}`, name, input });
      if (out.type !== "approval") throw new Error(`${name}: expected a card, got ${out.type}`);
      cards[name] = {
        title: out.approval.title,
        detail: out.approval.detail,
        approveAlways: out.approval.approveAlways,
      };
      // Nothing reached Google (not even a read of the document) before a person decided.
      expect(fake.state.executions.length).toBe(before);
    }
    expect(cards.google_docs_create_tab?.title).toBe("Google Docs (ana@acme.com): Create tab");
    expect(cards.google_docs_create_tab?.detail).toContain(`document_id=${DOC_ID}`);
    expect(cards.google_docs_create_tab?.detail).toContain("Resumo");
    expect(cards.google_docs_create_and_populate_table?.detail).toContain(`documentId=${DOC_ID}`);
    // The person reads what goes into the table: its size and the text of the cells.
    for (const part of ["rows=2", "columns=2", "Plano", "Preço", "Básico", "R$ 10 mil"])
      expect(cards.google_docs_create_and_populate_table?.detail).toContain(part);
    // What "Aprovar sempre" would keep on these cards: the action by its name, never a document.
    expect(cards.google_docs_create_tab?.approveAlways).toEqual({ tool: "create_tab", actions: [] });
  });

  test("after a table and a tab are made, docs_edit and the undo of an earlier edit still land, and refuse nothing", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Proposta", "Valor: R$ 10 mil por mês."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const source = createComposioDocsToolSource({ composio: { client } });
    const ctx = await runOf(f);
    const tools = new Map((await source.tools(ctx)).map((t) => [t.name, t]));
    const run = (name: string) => {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      return t;
    };

    // 1. An earlier edit of the agent.
    const first = await run("google_docs_docs_edit").execute(
      {
        document: DOC_ID,
        revision_id: "rev-1",
        operations: [{ type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" }],
      },
      { ...ctx, approved: true },
    );
    expect(first.isError).toBeFalsy();
    const editId = (first.data as { editId: string }).editId;
    expect(readDocument(state.doc).text).toContain("R$ 12 mil");

    // 2. Someone (the table and tab actions, run as the account) adds a table to the first tab and a second tab.
    const table = {
      startIndex: 2000,
      endIndex: 2020,
      table: {
        rows: 1,
        columns: 2,
        tableRows: [
          {
            tableCells: [
              {
                content: [
                  {
                    startIndex: 2002,
                    endIndex: 2007,
                    paragraph: { elements: [{ startIndex: 2002, endIndex: 2007, textRun: { content: "Item\n" } }] },
                  },
                ],
              },
              {
                content: [
                  {
                    startIndex: 2008,
                    endIndex: 2013,
                    paragraph: { elements: [{ startIndex: 2008, endIndex: 2013, textRun: { content: "R$ 5\n" } }] },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    const moved = fakeDoc(["Proposta", "Valor: R$ 12 mil por mês."], "rev-9", { documentId: DOC_ID }) as RawDocument;
    const firstTab = moved.tabs?.[0];
    const secondTab = fakeDoc(["Resumo do contrato"], "rev-9").tabs?.[0];
    if (!firstTab?.documentTab?.body?.content || !secondTab?.documentTab)
      throw new Error("the fake document has no tab");
    firstTab.documentTab.body.content.push(table as never);
    state.doc = {
      ...moved,
      tabs: [firstTab, { ...secondTab, tabProperties: { tabId: "t.1", title: "Resumo" } }],
    };
    state.revision = 9;
    forgetDocReadings();

    // 3. A new edit of the first tab, at the new revision, and one of the new tab.
    const next = await run("google_docs_docs_edit").execute(
      {
        document: LINK,
        revision_id: "rev-9",
        operations: [{ type: "replace_text", find: "Proposta", replace: "Proposta comercial" }],
      },
      { ...ctx, approved: true },
    );
    expect(next.isError).toBeFalsy();
    const sent = state.updates.at(-1)?.requests ?? [];
    expect(JSON.stringify(sent)).toContain("Proposta comercial");
    expect(JSON.stringify(sent)).not.toContain("t.1");

    // The table lives at the end of the tab and the fake's rebuild drops it: put it back as Google keeps it.
    state.doc = {
      ...state.doc,
      tabs: [
        {
          ...(state.doc.tabs?.[0] ?? firstTab),
          documentTab: {
            ...(state.doc.tabs?.[0]?.documentTab ?? firstTab.documentTab),
            body: { content: [...(state.doc.tabs?.[0]?.documentTab?.body?.content ?? []), table as never] },
          },
        },
        { ...secondTab, tabProperties: { tabId: "t.1", title: "Resumo" } },
      ],
    };
    forgetDocReadings();

    // 4. The undo of the first edit lands too, or says so plainly: it never breaks the document.
    const undone = await run("google_docs_docs_undo").execute({ edit_id: editId }, { ...ctx, approved: true });
    expect(undone.isError).toBeFalsy();
    const text = readDocument(state.doc).text;
    expect(text).toContain("R$ 10 mil");
    expect(text).not.toContain("R$ 12 mil");
  });
});
