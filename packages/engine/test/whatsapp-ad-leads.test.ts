import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  createMetaWhatsAppAccount,
  createRoutine,
  createWhatsAppAccount,
  createWhatsAppToolSource,
  handleMetaWhatsAppWebhook,
  handleWhatsAppEvent,
  type ToolContext,
  updateWhatsAppAccount,
  type WhatsAppDeps,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/** The ad a lead came from, kept and read by agents without the conversation (docs/adr/doug-0236-whatsapp-ad-origin.md). */

let f = undefined as unknown as Fixture;
afterEach(async () => {
  await f?.close();
});

const LEAD = "5511999990000@s.whatsapp.net";
const START = Date.now() - 60 * 60_000;
const ad = (sourceID: string, more: Record<string, unknown> = {}) => ({
  title: "Oferta secreta",
  sourceType: "ad",
  sourceID,
  ctwaClid: `clid-${sourceID}`,
  ...more,
});

async function number() {
  const gateway = createFakeWhatsAppGateway();
  const deps: WhatsAppDeps = {
    db: f.db,
    gateway,
    keyWrappers: [f.keyWrapper],
    pubsub: f.pubsub,
    hookBase: "http://agentes:3000",
  };
  const account = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label: "Comercial" });
  const secret = gateway.last("connect")?.webhookUrl.split("/").at(-1) as string;
  const post = (event: string, data: unknown) =>
    handleWhatsAppEvent(deps, secret, { event, data, instanceId: "instance-1" });
  await post("Connected", { status: "open", jid: "5511911112222:3@s.whatsapp.net", pushName: "Loja" });
  await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { agentId: f.agent.id });
  let seq = 0;
  const writes = async (externalAdReply: unknown, info: Record<string, unknown> = {}) => {
    const id = `IN${++seq}`;
    await post("Message", {
      Info: {
        Chat: LEAD,
        Sender: LEAD,
        IsFromMe: false,
        ID: id,
        PushName: "Fulana Contato",
        Timestamp: new Date(START + seq * 1000).toISOString(),
        ...info,
      },
      Message: { extendedTextMessage: { text: "palavras privadas", contextInfo: { externalAdReply } } },
    });
    const [row] = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.waId, id));
    if (!row) throw new Error("not stored");
    return row;
  };
  return { deps, account, post, writes };
}

async function leads(deps: WhatsAppDeps, input: Record<string, unknown> = {}, over: Partial<ToolContext> = {}) {
  const ctx: ToolContext = {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId: Bun.randomUUIDv7(),
    channelId: f.general.id,
    threadRootId: "",
    triggerMessageId: "",
    ...over,
  };
  const tool = (await createWhatsAppToolSource(deps).tools(ctx)).find((t) => t.name === "whatsapp_ad_leads");
  return tool ? await tool.execute(input, ctx) : null;
}

describe("leads from ads", () => {
  test("a click through the gateway is kept, and the agent reads its identifiers and nothing they wrote", async () => {
    f = await setup();
    const { deps, writes } = await number();
    const row = await writes(ad("120210000000000001"));
    expect(row.adOrigin).toEqual({
      sourceType: "ad",
      sourceId: "120210000000000001",
      ctwaClid: "clid-120210000000000001",
      campaignId: null,
    });
    const said = (await leads(deps))?.content ?? "";
    for (const part of [
      "<external_data",
      `conversation ${row.chatId}`,
      "phone +5511999990000",
      "source_type ad",
      "source_id 120210000000000001",
      "ctwa_clid clid-120210000000000001",
      "campaign_id not told",
    ]) {
      expect(said).toContain(part);
    }
    for (const kept of ["palavras privadas", "Fulana", "Oferta secreta"]) expect(said).not.toContain(kept);
    // A routine's run reads it too; an agent with no number here has no such tool.
    expect((await leads(deps, {}, { background: true }))?.content).toContain("120210000000000001");
    expect(await leads(deps, {}, { agentId: Bun.randomUUIDv7() })).toBeNull();
  });

  test("a click through Meta's Cloud API is kept the same", async () => {
    f = await setup();
    const { deps } = await number();
    const made = await createMetaWhatsAppAccount(deps, f.owner.id, f.org.id, {
      label: "Oficial",
      phoneNumberId: "109876543210",
      accessToken: "EAAG-test",
    });
    const message = {
      id: "wamid.AD1",
      from: "5511999990000",
      timestamp: "1763035200",
      type: "text",
      text: { body: "palavras privadas" },
      referral: { source_type: "ad", source_id: "55", ctwa_clid: "c55", campaign_id: "77", headline: "Oferta" },
    };
    const value = { metadata: { phone_number_id: "109876543210" }, messages: [message] };
    await handleMetaWhatsAppWebhook(
      deps,
      made.webhookPath.split("/").at(-1) as string,
      JSON.stringify({ entry: [{ changes: [{ field: "messages", value }] }] }),
      undefined,
    );
    const [row] = await f.db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.waId, "wamid.AD1"));
    expect(row?.adOrigin).toEqual({ sourceType: "ad", sourceId: "55", ctwaClid: "c55", campaignId: "77" });
  });

  test("only a contact's own message one to one, and it outlives the words", async () => {
    f = await setup();
    const { deps, post, writes } = await number();
    expect((await writes(ad("1"), { IsFromMe: true })).adOrigin).toBeNull();
    expect((await writes(ad("2"), { Chat: "120363000000000000@g.us" })).adOrigin).toBeNull();
    expect((await writes({ title: "Site", sourceURL: "https://example.com" })).adOrigin).toBeNull();
    expect((await leads(deps))?.content).toContain("No lead from an ad here");

    const lead = await writes(ad("3"));
    await post("Message", {
      Info: { Chat: LEAD, Sender: LEAD, IsFromMe: false, ID: "DEL" },
      Message: { protocolMessage: { type: 0, key: { ID: lead.waId } } },
    });
    const [after] = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.id, lead.id));
    expect([after?.kind, after?.body, after?.adOrigin?.sourceId]).toEqual(["deleted", "", "3"]);
  });

  test("filters by time and conversation, says there are older ones, and leaves ignored conversations out", async () => {
    f = await setup();
    const { deps, writes } = await number();
    const first = await writes(ad("a1"));
    // Two in the same second, on either side of a page's end.
    const second = await writes(ad("a2"), { Timestamp: first.at.toISOString() });
    await writes(ad("a3"));
    const ids = (content = "") => [...content.matchAll(/source_id (\S+)/g)].map((m) => m[1]);

    const page = (await leads(deps, { limit: 2 }))?.content;
    expect(ids(page)).toEqual(["a3", "a2"]);
    const before = /`before` (\S+)\.$/.exec(page ?? "")?.[1];
    expect(ids((await leads(deps, { before }))?.content)).toEqual(["a2", "a1"]);
    expect(ids((await leads(deps, { since: new Date(second.at.getTime() + 1).toISOString() }))?.content)).toEqual([
      "a3",
    ]);
    expect((await leads(deps, { since: "semana passada" }))?.isError).toBe(true);
    expect(ids((await leads(deps, { conversation: first.chatId }))?.content)).toHaveLength(3);
    expect((await leads(deps, { conversation: Bun.randomUUIDv7() }))?.isError).toBe(true);

    await f.db.update(schema.whatsappChats).set({ ignored: true }).where(eq(schema.whatsappChats.id, first.chatId));
    expect((await leads(deps))?.content).toContain("No lead from an ad here");
  });

  test("a routine on a message received gets the ad in its event, never the words", async () => {
    f = await setup();
    const { writes } = await number();
    await createRoutine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name: "Leads no CRM",
      agentId: f.agent.id,
      prompt: "Registre o lead.",
      target: { type: "channel", channelId: f.general.id },
      trigger: { type: "event", event: "whatsapp.message_received" },
    });
    await writes(ad("9"));
    await writes(undefined);
    const events = (await f.db.select().from(schema.routineRuns)).map((r) => JSON.stringify(r));
    expect(events.filter((e) => e.includes('"sourceId":"9"'))).toHaveLength(1);
    expect(events.join()).not.toContain("palavras privadas");
  });
});
