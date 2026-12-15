import { afterEach, expect, test } from "bun:test";
import { createFakeApprovalPortal, createFakeWhatsAppGateway } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { ALL_TOOLS, FIELD_ALIASES, grantScopes } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

test("every field name the gateway puts right is a real field of the real tool, and the wrong one never is", async () => {
  // With a portal and a WhatsApp number the agent answers, so those tools are listed too.
  t = await createTestServer({
    whatsapp: createFakeWhatsAppGateway(),
    approvalPortal: createFakeApprovalPortal(),
    env: { WHATSAPP_HOOK_URL: "http://dougbot:3000", DOUGBOT_SECRET: "a-test-secret-that-is-long-enough-000" },
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId, channelId } = await seedOrg(owner);
  const number = await owner(`/api/app/organizations/${orgId}/whatsapp/accounts`, { json: { label: "Comercial" } });
  const { id } = (await number.json()) as { id: string };
  await t.db.update(schema.whatsappAccounts).set({ agentId }).where(eq(schema.whatsappAccounts.id, id));
  await grantScopes(t.db, orgId, agentId, [{ connectionId: null, scope: ALL_TOOLS }]);
  const tools = await t.engine.tools.granted({
    db: t.db,
    orgId,
    agentId,
    runId: crypto.randomUUID(),
    channelId,
    threadRootId: crypto.randomUUID(),
  } as never);
  const seen: string[] = [];
  for (const [name, fields] of Object.entries(FIELD_ALIASES)) {
    const tool = tools.find((x) => x.name === name);
    if (!tool) continue;
    seen.push(name);
    const known = Object.keys((tool.inputSchema.properties as object | undefined) ?? {});
    for (const [from, to] of Object.entries(fields)) {
      expect(`${name}: ${known.includes(to) ? to : "?"}`).toBe(`${name}: ${to}`);
      expect(`${name}: ${known.includes(from)}`).toBe(`${name}: false`);
    }
  }
  expect(Object.keys(FIELD_ALIASES).filter((n) => !seen.includes(n))).toEqual([]);
});
