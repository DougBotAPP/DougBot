import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  createAgent,
  createArtifact,
  createWhatsAppAccount,
  handleWhatsAppEvent,
  handoffWhatsAppChat,
  listWhatsAppAccountFiles,
  listWhatsAppChatMedia,
  listWhatsAppChats,
  listWhatsAppMessages,
  sendWhatsAppDriveFile,
  sendWhatsAppMessageFile,
  sendWhatsAppText,
  suggestWhatsAppReply,
  type WhatsAppAgentDeps,
  type WhatsAppDeps,
  whatsappGroupInfo,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * WhatsApp @mentions, workspace/conversation file re-sending, colleague handoff and agent calling (issue #661).
 */

let f: Fixture;
afterEach(() => f?.close());

const GROUP = "120363000000000001@g.us";
const JOAO = "5511999998888@s.whatsapp.net";
const MARIA = "5511977776666@s.whatsapp.net";
const OWN_JID = "5511911112222:3@s.whatsapp.net";
const AT = "2026-12-14T14:00:00Z";

function whatsapp(extra: Partial<WhatsAppDeps> = {}) {
  const gateway = createFakeWhatsAppGateway();
  const deps: WhatsAppDeps = {
    db: f.db,
    gateway,
    keyWrappers: [f.keyWrapper],
    pubsub: f.pubsub,
    hookBase: "http://agentes:3000",
    ...extra,
  };
  return { gateway, deps };
}

const secretOf = (gateway: ReturnType<typeof createFakeWhatsAppGateway>) => {
  const connect = gateway.last("connect");
  if (!connect) throw new Error("never connected");
  return connect.webhookUrl.split("/").at(-1) as string;
};

const ev = (name: string, data: unknown) => ({ event: name, data, instanceId: "instance-1" });

async function connected() {
  const { gateway, deps } = whatsapp();
  const account = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label: "Comercial" });
  const post = (payload: unknown) => handleWhatsAppEvent(deps, secretOf(gateway), payload);
  await post(ev("Connected", { status: "open", jid: OWN_JID, pushName: "Loja Doug" }));
  return { gateway, deps, account, post };
}

describe("WhatsApp mentions, group participants, files and handoff", () => {
  test("inbound mentions persist and resolve to contact names and isMe in listWhatsAppMessages", async () => {
    f = await setup();
    const { deps, account, post } = await connected();

    // Seed João's 1:1 chat so his contact name is known.
    await post(
      ev("Message", {
        Info: { Chat: JOAO, Sender: JOAO, IsFromMe: false, ID: "m-1", PushName: "João Silva", Timestamp: AT },
        Message: { conversation: "Oi!" },
      }),
    );

    // Group message mentioning both João and our own number.
    await post(
      ev("Message", {
        Info: { Chat: GROUP, Sender: MARIA, IsFromMe: false, ID: "m-group-1", PushName: "Maria", Timestamp: AT },
        groupData: { Name: "Projeto Alpha" },
        Message: {
          extendedTextMessage: {
            text: "Oi @5511999998888 e @5511911112222, fechou!",
            contextInfo: { mentionedJID: [JOAO, "5511911112222@s.whatsapp.net"] },
          },
        },
      }),
    );

    const { chats } = await listWhatsAppChats(deps, f.owner.id, f.org.id, account.id);
    const groupChat = chats.find((c) => c.group);
    if (!groupChat) throw new Error("group chat missing");

    const page = await listWhatsAppMessages(deps, f.owner.id, f.org.id, account.id, groupChat.id);
    const msg = page.messages[0];
    expect(msg?.mentions).toEqual([
      { jid: JOAO, phone: "5511999998888", name: "João Silva", isMe: false },
      { jid: "5511911112222@s.whatsapp.net", phone: "5511911112222", name: "Loja Doug", isMe: true },
    ]);
  });

  test("sendWhatsAppText sends mentionedJid in a group and persists mentions", async () => {
    f = await setup();
    const { gateway, deps, account, post } = await connected();

    await post(
      ev("Message", {
        Info: { Chat: GROUP, Sender: JOAO, IsFromMe: false, ID: "m-g1", PushName: "João Silva", Timestamp: AT },
        groupData: { Name: "Equipe" },
        Message: { conversation: "Bom dia" },
      }),
    );

    const { chats } = await listWhatsAppChats(deps, f.owner.id, f.org.id, account.id);
    const groupChat = chats.find((c) => c.group);
    if (!groupChat) throw new Error("group chat missing");

    await sendWhatsAppText(deps, f.owner.id, f.org.id, account.id, {
      chatId: groupChat.id,
      text: "Oi @5511999998888 tudo certo?",
      mentions: [JOAO],
    });

    const sentCall = gateway.last("send");
    expect(sentCall?.to).toBe(GROUP);
    expect(sentCall?.text).toBe("Oi @5511999998888 tudo certo?");
    expect(sentCall?.mentions).toEqual([JOAO]);

    const page = await listWhatsAppMessages(deps, f.owner.id, f.org.id, account.id, groupChat.id);
    expect(page.messages[0]?.mentions).toEqual([
      { jid: JOAO, phone: "5511999998888", name: "João Silva", isMe: false },
    ]);
  });

  test("a reply in a group says who wrote the message and shows it, or goes with no quote at all", async () => {
    f = await setup();
    const { gateway, deps, account, post } = await connected();
    const said = (id: string, sender: string, message: Record<string, unknown>) =>
      post(
        ev("Message", {
          Info: { Chat: GROUP, Sender: sender, IsFromMe: false, ID: id, PushName: "", Timestamp: AT },
          groupData: { Name: "Equipe" },
          Message: message,
        }),
      );
    const photo = { imageMessage: { URL: "https://mmg.whatsapp.net/a/b", mimetype: "image/jpeg", caption: "praia" } };
    await said("g-text", JOAO, { conversation: "é gratuito?" });
    await said("g-photo", MARIA, photo);
    await said("g-nobody", JOAO, { conversation: "quem disse?" });
    const { whatsappMessages: messages } = schema;
    await f.db.update(messages).set({ senderJid: "" }).where(eq(messages.waId, "g-nobody"));

    const chatId = (await listWhatsAppChats(deps, f.owner.id, f.org.id, account.id)).chats[0]?.id as string;
    const reply = async (waId: string) => {
      const [row] = await f.db.select({ id: messages.id }).from(messages).where(eq(messages.waId, waId));
      await sendWhatsAppText(deps, f.owner.id, f.org.id, account.id, { chatId, text: "sim", replyToId: row?.id });
      return gateway.last("send")?.quote;
    };
    expect(await reply("g-text")).toEqual({ id: "g-text", sender: JOAO, text: "é gratuito?", message: null });
    expect(await reply("g-photo")).toEqual({ id: "g-photo", sender: MARIA, text: "praia", message: photo });
    // The number's own message: the number, without the device part.
    expect(await reply("SENT1")).toMatchObject({ sender: "5511911112222@s.whatsapp.net", text: "sim" });
    // Nobody knows who wrote it: a quote would show on every phone as that person's own.
    expect(await reply("g-nobody")).toBeUndefined();
  });

  test("whatsappGroupInfo resolves contact and profile names for participants", async () => {
    f = await setup();
    const { gateway, deps, account, post } = await connected();

    gateway.groups.set(GROUP, {
      jid: GROUP,
      subject: "Clientes VIP",
      description: "",
      participants: [
        { jid: JOAO, lid: null, isAdmin: true, isSuperAdmin: false },
        { jid: MARIA, lid: null, isAdmin: false, isSuperAdmin: false },
      ],
    });

    await post(
      ev("Message", {
        Info: { Chat: JOAO, Sender: JOAO, IsFromMe: false, ID: "m-j", PushName: "João Contato", Timestamp: AT },
        Message: { conversation: "Oi" },
      }),
    );
    await post(
      ev("Message", {
        Info: { Chat: GROUP, Sender: MARIA, IsFromMe: false, ID: "m-m", PushName: "Maria Perfil", Timestamp: AT },
        groupData: { Name: "Clientes VIP" },
        Message: { conversation: "Oi grupo" },
      }),
    );

    const { chats } = await listWhatsAppChats(deps, f.owner.id, f.org.id, account.id);
    const groupChat = chats.find((c) => c.group);
    if (!groupChat) throw new Error("group chat missing");
    const info = await whatsappGroupInfo(deps, f.owner.id, f.org.id, groupChat.id);

    expect(info.participants.map((p) => ({ jid: p.jid, name: p.name, phone: p.phone, isAdmin: p.isAdmin }))).toEqual([
      { jid: JOAO, name: "João Contato", phone: "5511999998888", isAdmin: true },
      { jid: MARIA, name: "Maria Perfil", phone: "5511977776666", isAdmin: false },
    ]);
  });

  test("listWhatsAppAccountFiles lists attachments across chats and sendWhatsAppMessageFile/sendWhatsAppDriveFile re-send them with mentions", async () => {
    f = await setup();
    const { gateway, deps, account, post } = await connected();
    const artifacts = f.artifactDeps;

    // A document in the workspace Drive.
    const doc = await createArtifact(artifacts, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Proposta Comercial",
      content: { kind: "document", markdown: "# Proposta\nValor: R$ 5.000" },
    });

    // A PDF received in a 1:1 WhatsApp chat.
    await post(
      ev("Message", {
        Info: { Chat: JOAO, Sender: JOAO, IsFromMe: false, ID: "m-doc-1", PushName: "João", Timestamp: AT },
        Message: {
          documentMessage: {
            mimetype: "application/pdf",
            fileName: "contrato-assinado.pdf",
            caption: "Segue contrato",
            directPath: "/v/t62.7119-24/doc",
          },
        },
      }),
    );
    gateway.downloadMedia = async () => ({ mimeType: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) });

    // A group conversation to send both files into.
    await post(
      ev("Message", {
        Info: { Chat: GROUP, Sender: MARIA, IsFromMe: false, ID: "m-grp", PushName: "Maria", Timestamp: AT },
        groupData: { Name: "Fechamento" },
        Message: { conversation: "Pode mandar os arquivos aqui" },
      }),
    );

    const { items } = await listWhatsAppAccountFiles(deps, f.owner.id, f.org.id, account.id, { q: "contrato" });
    expect(items).toHaveLength(1);
    expect(items[0]?.fileName).toBe("contrato-assinado.pdf");
    expect(items[0]?.chatName).toBe("João");

    const { chats } = await listWhatsAppChats(deps, f.owner.id, f.org.id, account.id);
    const groupChat = chats.find((c) => c.group);
    const firstFile = items[0];
    if (!groupChat || !firstFile) throw new Error("group chat or file missing");

    await sendWhatsAppDriveFile({ ...deps, artifacts }, f.owner.id, f.org.id, account.id, {
      chatId: groupChat.id,
      artifactId: doc.id,
      caption: "@5511977776666 segue a proposta",
      mentions: [MARIA],
    });
    const driveCall = gateway.last("file");
    expect(driveCall?.to).toBe(GROUP);
    expect(driveCall?.caption).toBe("@5511977776666 segue a proposta");
    expect(driveCall?.mentions).toEqual([MARIA]);

    await sendWhatsAppMessageFile(deps, f.owner.id, f.org.id, account.id, {
      chatId: groupChat.id,
      sourceMessageId: firstFile.messageId,
      caption: "Anexo do João @5511977776666",
      mentions: [MARIA],
    });
    const waCall = gateway.last("file");
    expect(waCall?.to).toBe(GROUP);
    expect(waCall?.fileName).toBe("contrato-assinado.pdf");
    expect(waCall?.mentions).toEqual([MARIA]);
  });

  test("handoffWhatsAppChat notifies colleague without sending anything to WhatsApp", async () => {
    f = await setup();
    const colleague = await addMember(f.db, f.org.id, "member", "Bruno");
    const { gateway, deps, account, post } = await connected();

    await post(
      ev("Message", {
        Info: { Chat: JOAO, Sender: JOAO, IsFromMe: false, ID: "m-1", PushName: "João", Timestamp: AT },
        Message: { conversation: "Preciso falar com o financeiro" },
      }),
    );
    const { chats } = await listWhatsAppChats(deps, f.owner.id, f.org.id, account.id);
    const chat = chats[0];
    if (!chat) throw new Error("chat missing");

    const beforeSends = gateway.calls.filter((c) => c.op === "send").length;
    await handoffWhatsAppChat(deps, f.owner.id, f.org.id, account.id, chat.id, {
      toUserId: colleague.id,
      note: "Cliente pediu segunda via do boleto",
    });
    expect(gateway.calls.filter((c) => c.op === "send").length).toBe(beforeSends);

    const notices = await f.db.select().from(schema.notifications).where(eq(schema.notifications.userId, colleague.id));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe("whatsapp_needs_person");
    expect(notices[0]?.source).toMatchObject({ accountId: account.id, chatId: chat.id });
    expect(notices[0]?.latest).toMatchObject({ reason: "handoff", body: "Cliente pediu segunda via do boleto" });

    // Owner manages connectors, so Bruno was also granted access to the number.
    const [updatedAccount] = await f.db
      .select()
      .from(schema.whatsappAccounts)
      .where(eq(schema.whatsappAccounts.id, account.id));
    expect(updatedAccount?.people).toContain(colleague.id);
  });

  test("suggestWhatsAppReply supports calling a specific workspace agent by agentId", async () => {
    f = await setup({ reply: () => ({ chunks: [JSON.stringify({ text: "Oi João! Sua fatura vence dia 15." })] }) });
    const { deps, account, post } = await connected();
    const finance = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "FinBot",
        handle: "finbot",
        role: "Financeiro",
        instructions: "Cuida do financeiro.",
        model: f.agent.model,
        credentialId: f.agent.credentialId,
        ownerUserId: f.owner.id,
      },
      { model: f.agent.model },
    );

    await post(
      ev("Message", {
        Info: { Chat: JOAO, Sender: JOAO, IsFromMe: false, ID: "m-1", PushName: "João", Timestamp: AT },
        Message: { conversation: "Qual o vencimento da fatura?" },
      }),
    );
    const { chats } = await listWhatsAppChats(deps, f.owner.id, f.org.id, account.id);
    const chat = chats[0];
    if (!chat) throw new Error("chat missing");

    const agentDeps: WhatsAppAgentDeps = {
      ...deps,
      models: f.gateway,
      machines: null,
    };

    const res = await suggestWhatsAppReply(agentDeps, f.owner.id, f.org.id, account.id, chat.id, {
      kind: "reply",
      direction: "Avise que vence dia 15",
      save: true,
      agentId: finance.id,
    });
    expect(res.text).toContain("dia 15");
    expect(res.suggestion?.agentId).toBe(finance.id);
  });

  test("listWhatsAppChatMedia and listWhatsAppAccountFiles strip inline JPEGThumbnail blobs in SQL with full parity", async () => {
    f = await setup();
    const { deps, account, post } = await connected();
    const bigThumb = Buffer.alloc(16 * 1024, 0x42).toString("base64");
    await post(
      ev("Message", {
        Info: { Chat: JOAO, Sender: JOAO, IsFromMe: false, ID: "m-img", PushName: "João", Timestamp: AT },
        Message: {
          imageMessage: {
            mimetype: "image/jpeg",
            caption: "Foto grande",
            width: 1280,
            height: 720,
            directPath: "/v/t62/img.enc",
            JPEGThumbnail: bigThumb,
          },
        },
      }),
    );
    await post(
      ev("Message", {
        Info: { Chat: JOAO, Sender: JOAO, IsFromMe: false, ID: "m-doc", PushName: "João", Timestamp: AT },
        Message: {
          documentMessage: {
            mimetype: "application/pdf",
            fileName: "proposta.pdf",
            caption: "Proposta",
            directPath: "/v/t62/doc.enc",
            jpegThumbnail: bigThumb,
          },
        },
      }),
    );
    const { chats } = await listWhatsAppChats(deps, f.owner.id, f.org.id, account.id);
    const chat = chats[0];
    if (!chat) throw new Error("chat missing");

    let mediaResult: Awaited<ReturnType<typeof listWhatsAppChatMedia>> | undefined;
    const mediaStmts = await statementsDuring(async () => {
      mediaResult = await listWhatsAppChatMedia(deps, f.owner.id, f.org.id, account.id, chat.id, "media");
    });
    expect(mediaResult?.items).toHaveLength(1);
    expect(mediaResult?.items[0]).toMatchObject({
      kind: "image",
      body: "Foto grande",
      file: true,
      size: { width: 1280, height: 720 },
    });
    expect(mediaStmts.some((s) => s.includes("JPEGThumbnail") && s.includes("#-"))).toBe(true);

    let filesResult: Awaited<ReturnType<typeof listWhatsAppAccountFiles>> | undefined;
    const filesStmts = await statementsDuring(async () => {
      filesResult = await listWhatsAppAccountFiles(deps, f.owner.id, f.org.id, account.id);
    });
    expect(filesResult?.items).toHaveLength(2);
    expect(filesResult?.items.find((i) => i.fileName === "proposta.pdf")).toMatchObject({
      kind: "document",
      mimeType: "application/pdf",
      caption: "Proposta",
    });
    expect(filesStmts.some((s) => s.includes("JPEGThumbnail") && s.includes("#-"))).toBe(true);
  });
});
