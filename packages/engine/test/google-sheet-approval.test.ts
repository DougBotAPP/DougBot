import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { CONNECTOR_ALL, createAgent, createToolGateway, grantScopes, invokeWithChip, runWhere } from "../src";
import { approvedGoogleSheetEdit, googleFileEditRule } from "../src/approval-rules";
import { customScope } from "../src/connectors/custom";
import { composioToolkitUrl } from "../src/connectors/presets";
import { spreadsheetEditFileId } from "../src/google-sheet-approval";
import { addMember, type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

test("an admin's spreadsheet rule is limited to the file and the connector account present at activation", async () => {
  const f = await setup({});
  fixture = f;
  const connectionId = crypto.randomUUID();
  const fileId = "spreadsheet_one";
  const accountId = "account-one";
  await f.db.insert(schema.connectorConnections).values({
    id: connectionId,
    orgId: f.org.id,
    connector: `custom:${connectionId}`,
    label: "Sheets",
    serverUrl: composioToolkitUrl("googlesheets"),
    authType: "oauth",
    toolPrefix: "sheets",
    composioAccountId: accountId,
  });
  const otherConnectionId = crypto.randomUUID();
  await f.db.insert(schema.connectorConnections).values({
    id: otherConnectionId,
    orgId: f.org.id,
    connector: `custom:${otherConnectionId}`,
    label: "Other Sheets",
    serverUrl: composioToolkitUrl("googlesheets"),
    authType: "oauth",
    toolPrefix: "other_sheets",
    composioAccountId: "other-account",
  });
  const toggle = (actorId: string, enabled: boolean) =>
    googleFileEditRule(f.db, f.org.id, actorId, f.general.id, "spreadsheets", fileId, enabled, connectionId);
  const resolve = () => approvedGoogleSheetEdit(f.db, f.org.id, connectionId, { fileId, accountId });
  expect(await resolve()).toBeNull();
  const viewer = await addMember(f.db, f.org.id, "member", "viewer");
  await expect(toggle(viewer.id, true)).rejects.toThrow();
  expect((await toggle(f.owner.id, true)).enabled).toBe(true);
  expect(await resolve()).toBeTruthy();
  expect(
    await approvedGoogleSheetEdit(f.db, f.org.id, otherConnectionId, { fileId, accountId: "other-account" }),
  ).toBeNull();
  const second = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    {
      name: "Editor",
      handle: "editor",
      role: "Editor",
      instructions: "Edit sheets.",
      credentialId: f.credential.id,
    },
    { model: "claude-sonnet-5-5" },
  );
  const scope = customScope(connectionId, "approval");
  let writes = 0;
  const name = "sheets_delete_sheet";
  const tools = createToolGateway({
    sources: [
      {
        name: "sheets-test",
        tools: async () => [
          {
            name,
            scope,
            connectionId,
            description: "Delete a tab",
            sensitive: true,
            external: true,
            inputSchema: {
              type: "object",
              properties: { spreadsheet_id: { type: "string" }, sheet_id: { type: "number" } },
              required: ["spreadsheet_id", "sheet_id"],
              additionalProperties: false,
            },
            googleSheetEdit: (input) => {
              const fileId = spreadsheetEditFileId("GOOGLESHEETS_DELETE_SHEET", input);
              return fileId ? { fileId, accountId } : null;
            },
            execute: async () => {
              writes += 1;
              return { content: "deleted tab" };
            },
          },
        ],
      },
    ],
  });
  let calls = 0;
  const call = async (agent: Fixture["agent"], spreadsheet_id: unknown, sheet_id: number) => {
    const ctx = await runContext({ ...f, agent });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    if (!run) throw new Error("missing run");
    return invokeWithChip(
      { deps: { db: f.db, pubsub: f.pubsub }, tools, ctx, where: runWhere(run), turnTools: null },
      {
        id: `sheets-${++calls}`,
        name,
        input: { spreadsheet_id, sheet_id, why: "The person asked to delete this specific tab from the spreadsheet." },
      },
    );
  };
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId, scope: CONNECTOR_ALL }]);
  await call(second, fileId, 20);
  expect(writes).toBe(0);
  await grantScopes(f.db, f.org.id, second.id, [{ connectionId, scope: customScope(connectionId, "read") }]);
  await call(second, fileId, 20);
  expect(writes).toBe(0);
  await grantScopes(f.db, f.org.id, second.id, [{ connectionId, scope: CONNECTOR_ALL }]);
  expect(await call(f.agent, fileId, 10)).toMatchObject({
    type: "result",
    ran: { status: "approved", decidedByUserId: f.owner.id, ruleId: expect.any(String), executedAt: expect.any(Date) },
  });
  expect((await call(second, fileId, 20)).type).toBe("result");
  expect(writes).toBe(2);
  expect(await call(second, "spreadsheet_two", 20)).toMatchObject({ type: "approval" });
  await call(second, { id: fileId }, 20);
  expect(writes).toBe(2);

  expect(
    await approvedGoogleSheetEdit(f.db, f.org.id, connectionId, { fileId: "spreadsheet_two", accountId }),
  ).toBeNull();
  await f.db
    .update(schema.connectorConnections)
    .set({ composioAccountId: "account-two" })
    .where(eq(schema.connectorConnections.id, connectionId));
  expect(await resolve()).toBeNull();
  expect(await approvedGoogleSheetEdit(f.db, f.org.id, connectionId, { fileId, accountId: "account-two" })).toBeNull();
  await f.db
    .update(schema.connectorConnections)
    .set({ composioAccountId: accountId })
    .where(eq(schema.connectorConnections.id, connectionId));
  expect((await toggle(f.owner.id, false)).enabled).toBe(false);
  expect((await call(second, fileId, 20)).type).toBe("approval");
  expect(writes).toBe(2);
  expect(await resolve()).toBeNull();
});

test("cell writes and tab deletions use the spreadsheet ID and reject invalid or out-of-scope targets", () => {
  const spreadsheet_id = "spreadsheet_one";
  expect(spreadsheetEditFileId("GOOGLESHEETS_VALUES_UPDATE", { spreadsheet_id, range: "First!A1" })).toBe(
    spreadsheet_id,
  );
  expect(spreadsheetEditFileId("GOOGLESHEETS_DELETE_SHEET", { spreadsheet_id, sheet_id: 77 })).toBe(spreadsheet_id);
  expect(spreadsheetEditFileId("GOOGLESHEETS_DELETE_SHEET", { spreadsheet_id: "spreadsheet_one/tab" })).toBeNull();
  expect(spreadsheetEditFileId("GOOGLEDRIVE_DELETE_FILE", { spreadsheet_id })).toBeNull();
  expect(spreadsheetEditFileId("GOOGLEDRIVE_CREATE_PERMISSION", { spreadsheet_id })).toBeNull();
  expect(spreadsheetEditFileId("GOOGLESHEETS_SPREADSHEETS_SHEETS_COPY_TO", { spreadsheet_id })).toBeNull();
});

test("Sheets forwards only the requested range and offers no Docs-style edit or undo action", async () => {
  const { composioServiceOf, composioSession } = await import("../src/connectors/composio");
  const { createFakeComposioClient } = await import("@dougbot/adapters");
  const service = composioServiceOf(composioToolkitUrl("googlesheets"));
  if (!service) throw new Error("Missing Google Sheets");
  const calls: unknown[] = [];
  const session = composioSession(
    {
      ...createFakeComposioClient().client,
      async executeTool(action, account, input) {
        calls.push([action, account.connectedAccountId, input]);
        return { updatedRange: "Budget!B2", updatedCells: 1 };
      },
    },
    service,
    { connectedAccountId: "account-one", userId: "user", toolkit: "googlesheets" },
  );
  const input = { spreadsheet_id: "spreadsheet_one", range: "Budget!B2", values: [[42]] };
  expect((await session.callTool("values_update", input)).isError).toBe(false);
  for (const name of ["sheets_edit", "sheets_undo"]) {
    expect((await session.callTool(name, input)).isError).toBe(true);
  }
  expect(calls).toEqual([
    [
      "GOOGLESHEETS_VALUES_UPDATE",
      "account-one",
      { spreadsheet_id: "spreadsheet_one", range: "Budget!B2", values: [[42]] },
    ],
  ]);
});
