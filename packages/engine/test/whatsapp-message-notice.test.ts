import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createFakePushSender, createFakeWhatsAppGateway, userTopic } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  createJobHandlers,
  createWhatsAppAccount,
  drainOutbox,
  handleWhatsAppEvent,
  listNotifications,
  type NotificationView,
  notificationCounts,
  readWhatsAppChat,
  registerPushDevice,
  setNoticePref,
  updateWhatsAppChatMeta,
  type WhatsAppDeps,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * What people write to a WhatsApp number reaches the number's people on their devices when no agent answers it
 * (docs/adr/doug-0001-whatsapp-numbers.md, addendum 2026-12-21).
 */

let f: Fixture;
afterEach(async () => {
  setSystemTime();
  await f?.close();
});

const GROUP = "120363000000000001@g.us";
const JOAO = "5511999998888@s.whatsapp.net";
const OWN = "5511911112222@s.whatsapp.net";
const PHONE = "b1a0".repeat(16);

type Upserted = { type: "notification.upserted"; notification: NotificationView; alert: boolean };
type Event = Upserted | { type: "notification.removed"; id: string };

async function connected() {
  f = await setup();
  const gateway = createFakeWhatsAppGateway();
  const deps: WhatsAppDeps = {
    db: f.db,
    gateway,
    keyWrappers: [f.keyWrapper],
    pubsub: f.pubsub,
    hookBase: "http://dougbot:3000",
  };
  const account = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label: "Comercial" });
  const secret = gateway.last("connect")?.webhookUrl.split("/").at(-1) as string;
  const post = (event: string, data: unknown) =>
    handleWhatsAppEvent(deps, secret, { event, data, instanceId: "instance-1" });
  await post("Connected", { status: "open", jid: OWN.replace("@", ":3@"), pushName: "Loja" });
  const events: Event[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => events.push(e as Event));
  let n = 0;
  /** A message to the number, now unless said. */
  const write = async (
    message: Record<string, unknown> | string,
    { chat = JOAO, fromMe = false, name = "João Silva", group = "Projeto Alpha" } = {},
  ) => {
    n += 1;
    await post("Message", {
      Info: {
        Chat: chat,
        Sender: fromMe ? OWN : JOAO,
        IsFromMe: fromMe,
        ID: `m-${n}`,
        PushName: name,
        Timestamp: new Date().toISOString(),
      },
      ...(chat === GROUP ? { groupData: { Name: group } } : {}),
      Message: typeof message === "string" ? { conversation: message } : message,
    });
    const [row] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.jid, chat));
    return row as NonNullable<typeof row>;
  };
  const rows = () =>
    f.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.kind, "whatsapp_message" as never));
  const notices = () =>
    events.filter(
      (e): e is Upserted => e.type === "notification.upserted" && e.notification.kind === "whatsapp_message",
    );
  const set = (values: Partial<typeof schema.whatsappAccounts.$inferInsert>) =>
    f.db.update(schema.whatsappAccounts).set(values).where(eq(schema.whatsappAccounts.id, account.id));
  return { deps, account, post, write, rows, notices, events, set };
}

describe("a message on a WhatsApp number", () => {
  test("reaches its people, titled by the contact, and stays out of the inbox and its count", async () => {
    const { deps, write, rows, notices, account } = await connected();
    const chat = await write("Oi, vocês abrem sábado?");
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({
      alert: true,
      notification: {
        source: { accountId: account.id, chatId: chat.id },
        latest: { title: "João Silva", text: "Oi, vocês abrem sábado?" },
      },
    });
    expect(await rows()).toHaveLength(1);
    const listed = await listNotifications(deps, f.owner.id, f.org.id, {});
    expect(listed.items).toEqual([]);
    expect(await notificationCounts(deps, f.owner.id, f.org.id)).toMatchObject({ unread: 0, waiting: 0 });
  });

  test("three in a row are one ring; later, the conversation still unread rings again", async () => {
    const { write, rows, notices } = await connected();
    const start = Date.now();
    await write("Oi");
    setSystemTime(new Date(start + 5_000));
    await write("Tudo bem?");
    setSystemTime(new Date(start + 65_000));
    await write("Alguém aí?");
    expect(notices().map((e) => e.alert)).toEqual([true, false, true]);
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ count: 3, latest: { text: "Alguém aí?" } });
  });

  test("a voice message, a picture and a file say what they are", async () => {
    const { write, rows } = await connected();
    const latest = async () => (await rows())[0]?.latest;
    await write({ audioMessage: { mimetype: "audio/ogg", seconds: 4 } });
    expect(await latest()).toMatchObject({ media: "voice" });
    await write({ imageMessage: { mimetype: "image/jpeg" } });
    expect(await latest()).toMatchObject({ media: "photo" });
    await write({ imageMessage: { mimetype: "image/jpeg", caption: "Este modelo" } });
    expect(await latest()).toMatchObject({ text: "Este modelo" });
    expect((await latest())?.media).toBeUndefined();
    await write({ documentMessage: { mimetype: "application/pdf", fileName: "pedido.pdf" } });
    expect(await latest()).toMatchObject({ text: "pedido.pdf" });
  });

  test("an agent answering on its own means no notice; one that only suggests, rests or is off means one", async () => {
    const { write, rows, set } = await connected();
    await set({ agentId: f.agent.id, agentOn: true, agentMode: "auto" });
    const chat = await write("Oi");
    expect(await rows()).toEqual([]);

    await f.db.update(schema.whatsappChats).set({ personAt: new Date() }).where(eq(schema.whatsappChats.id, chat.id));
    await write("Ainda aí?");
    expect(await rows()).toHaveLength(1);

    await f.db.delete(schema.notifications);
    await f.db
      .update(schema.whatsappChats)
      .set({ personAt: null, agentOff: true })
      .where(eq(schema.whatsappChats.id, chat.id));
    await write("Oi?");
    expect(await rows()).toHaveLength(1);

    await f.db.delete(schema.notifications);
    await f.db.update(schema.whatsappChats).set({ agentOff: false }).where(eq(schema.whatsappChats.id, chat.id));
    await set({ agentMode: "suggest" });
    await write("Qual o preço?");
    expect(await rows()).toHaveLength(1);
  });

  test("a group only when the number is called: an @ or a reply to it", async () => {
    const { write, rows } = await connected();
    await write("Bom dia, pessoal", { chat: GROUP });
    expect(await rows()).toEqual([]);
    await write(
      { extendedTextMessage: { text: "@5511911112222 consegue hoje?", contextInfo: { mentionedJID: [OWN] } } },
      { chat: GROUP },
    );
    expect((await rows())[0]?.latest).toMatchObject({
      title: "Projeto Alpha",
      sender: "João Silva",
      text: "@5511911112222 consegue hoje?",
    });

    await f.db.delete(schema.notifications);
    await write("Mando às 15h", { chat: GROUP, fromMe: true });
    await write(
      { extendedTextMessage: { text: "Fechado", contextInfo: { stanzaID: "m-3", participant: OWN } } },
      { chat: GROUP },
    );
    expect((await rows())[0]?.latest).toMatchObject({ text: "Fechado" });
  });

  test("an ignored conversation, an old message and our own say nothing", async () => {
    const { deps, account, write, rows, post } = await connected();
    const chat = await write("Promoção!");
    await updateWhatsAppChatMeta(deps, f.owner.id, f.org.id, account.id, chat.id, { ignored: true });
    await f.db.delete(schema.notifications);
    await write("Promoção de novo!");
    await write("Oi, sou eu", { chat: "5511977776666@s.whatsapp.net", fromMe: true });
    await post("Message", {
      Info: {
        Chat: "5511966665555@s.whatsapp.net",
        Sender: "5511966665555@s.whatsapp.net",
        IsFromMe: false,
        ID: "old",
        PushName: "Ana",
        Timestamp: "2026-01-01T10:00:00Z",
      },
      Message: { conversation: "De meses atrás" },
    });
    expect(await rows()).toEqual([]);
  });

  test("reading it, or answering on the phone, takes the notice away", async () => {
    const { deps, account, write, rows, events } = await connected();
    const chat = await write("Oi");
    await readWhatsAppChat(deps, f.owner.id, f.org.id, account.id, chat.id);
    expect((await rows())[0]?.doneAt).not.toBeNull();
    expect(events.some((e) => e.type === "notification.removed")).toBe(true);
    await write("Mais uma coisa");
    expect((await rows()).filter((r) => !r.doneAt)).toHaveLength(1);
    await write("Diga!", { fromMe: true });
    expect((await rows()).filter((r) => !r.doneAt)).toEqual([]);
  });

  test("the push says the contact and the words, opens the conversation, and follows the person's switch", async () => {
    const { account, write } = await connected();
    await registerPushDevice(f.db, f.owner.id, { token: PHONE, platform: "ios", locale: "pt-BR" });
    const push = createFakePushSender();
    const drain = () => drainOutbox(f.db, createJobHandlers({ ...f.jobDeps, push }));
    const chat = await write("Oi, vocês abrem sábado?");
    await drain();
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]).toMatchObject({
      title: "João Silva",
      body: "Oi, vocês abrem sábado?",
      data: { kind: "whatsapp_message", accountId: account.id, chatId: chat.id },
    });
    await write(
      { extendedTextMessage: { text: "@5511911112222 e aí?", contextInfo: { mentionedJID: [OWN] } } },
      { chat: GROUP },
    );
    await drain();
    expect(push.sent[1]).toMatchObject({ title: "Projeto Alpha", body: "João Silva: @5511911112222 e aí?" });

    await f.db.delete(schema.notifications);
    await setNoticePref(f.db, f.org.id, f.owner.id, "whatsapp", false);
    await write("Alguém?");
    await drain();
    expect(push.sent).toHaveLength(2);
  });
});
