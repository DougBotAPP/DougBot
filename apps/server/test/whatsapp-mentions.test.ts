import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

/**
 * End-to-end HTTP QA for WhatsApp @mentions, Drive/WhatsApp file re-sending, colleague handoff,
 * and calling a specific agent over the real Hono/OpenAPI routes (issue #661).
 */

let t: TestServer | undefined;
afterEach(async () => {
  const current = t;
  t = undefined;
  await current?.close();
});

const GROUP = "120363041234567899@g.us";
const JOAO = "5511999998888@s.whatsapp.net";
const MARIA = "5511977776666@s.whatsapp.net";
const OWN_JID = "5511911112222@s.whatsapp.net";

async function start() {
  const gateway = createFakeWhatsAppGateway();
  const server = await createTestServer({
    whatsapp: gateway,
    reply: () => ({ chunks: [JSON.stringify({ text: "Resposta sugerida pelo agente específico." })] }),
    env: { WHATSAPP_HOOK_URL: "http://dougbot:3000", DOUGBOT_SECRET: "a-test-secret-that-is-long-enough-000" },
  });
  t = server;
  const owner = browser(server);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}/whatsapp`;
  const accountRes = await owner(`${base}/accounts`, { json: { label: "Comercial" } });
  expect(accountRes.status).toBe(201);
  const account = (await accountRes.json()) as { id: string };
  const secret = gateway.last("connect")?.webhookUrl.split("/").at(-1);
  const post = async (event: string, data: unknown) => {
    const res = await server.app.request(`/api/webhooks/whatsapp/${secret}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event, data, instanceId: "instance-1" }),
    });
    expect(res.status).toBe(200);
  };
  await post("Connected", { status: "open", jid: OWN_JID, pushName: "Loja Doug" });

  // Seed 1:1 chat for João (contact name + PDF attachment) and a group chat with a received mention.
  await post("Message", {
    Info: {
      Chat: JOAO,
      Sender: JOAO,
      IsFromMe: false,
      ID: "IN1",
      PushName: "João Silva",
      Timestamp: "2026-12-14T12:00:00Z",
    },
    Message: {
      documentMessage: {
        mimetype: "application/pdf",
        fileName: "tabela-2026.pdf",
        caption: "Tabela atualizada",
        directPath: "/v/t62.7119-24/doc",
      },
    },
  });
  gateway.downloadMedia = async () => ({
    mimeType: "application/pdf",
    bytes: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]),
  });

  await post("Message", {
    Info: {
      Chat: GROUP,
      Sender: MARIA,
      IsFromMe: false,
      ID: "IN2",
      PushName: "Maria Souza",
      IsGroup: true,
      Timestamp: "2026-12-14T12:05:00Z",
    },
    groupData: { Name: "Projeto Alpha" },
    Message: {
      extendedTextMessage: {
        text: "Oi @5511999998888 e @5511911112222, tudo certo?",
        contextInfo: { mentionedJID: [JOAO, OWN_JID] },
      },
    },
  });

  gateway.groups.set(GROUP, {
    jid: GROUP,
    subject: "Projeto Alpha",
    description: "",
    participants: [
      { jid: JOAO, lid: null, isAdmin: true, isSuperAdmin: false },
      { jid: MARIA, lid: null, isAdmin: false, isSuperAdmin: false },
    ],
  });

  const { chats } = (await (await owner(`${base}/accounts/${account.id}/chats`)).json()) as {
    chats: { id: string; group: boolean }[];
  };
  const groupId = chats.find((c) => c.group)?.id ?? "";
  const dmId = chats.find((c) => !c.group)?.id ?? "";
  expect(groupId).toBeTruthy();
  expect(dmId).toBeTruthy();

  return { server, gateway, owner, orgId, agentId, base, account, groupId, dmId };
}

describe("WhatsApp mentions, files, handoff and agent call over HTTP (#661)", () => {
  test("group-info resolves names, messages return resolved mentions, and POST /messages + multipart /files carry mentionedJid", async () => {
    const f = await start();

    // 1. Group info returns resolved contact/profile names.
    const giRes = await f.owner(`${f.base}/chats/${f.groupId}/group-info`);
    expect(giRes.status).toBe(200);
    const gi = (await giRes.json()) as { participants: { jid: string; name: string; phone: string | null }[] };
    expect(gi.participants.map((p) => ({ jid: p.jid, name: p.name }))).toEqual([
      { jid: JOAO, name: "João Silva" },
      { jid: MARIA, name: "Maria Souza" },
    ]);

    // 2. Inbound message returns resolved mentions with isMe.
    const listRes = await f.owner(`${f.base}/accounts/${f.account.id}/chats/${f.groupId}/messages`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as {
      messages: { id: string; mentions: { jid: string; phone: string | null; name: string; isMe: boolean }[] }[];
    };
    const inboundId = list.messages[0]?.id;
    expect(list.messages[0]?.mentions).toEqual([
      { jid: JOAO, phone: "5511999998888", name: "João Silva", isMe: false },
      { jid: OWN_JID, phone: "5511911112222", name: "Loja Doug", isMe: true },
    ]);

    // 3. Outgoing text carries mentions -> Evolution Go receives mentionedJid.
    const sendRes = await f.owner(`${f.base}/accounts/${f.account.id}/messages`, {
      json: {
        chatId: f.groupId,
        text: "Fechado @5511999998888!",
        mentions: [JOAO],
        replyToId: inboundId,
      },
    });
    expect(sendRes.status).toBe(201);
    const textCall = f.gateway.last("send");
    expect(textCall?.mentions).toEqual([JOAO]);
    expect(textCall?.text).toBe("Fechado @5511999998888!");

    // 4. Multipart file upload carries mentions JSON field.
    const form = new FormData();
    form.append("chatId", f.groupId);
    form.append("caption", "Segue PDF @5511977776666");
    form.append("mentions", JSON.stringify([MARIA]));
    form.append("file", new File([new Uint8Array([37, 80, 68, 70])], "anexo.pdf", { type: "application/pdf" }));
    const fileRes = await f.owner(`${f.base}/accounts/${f.account.id}/files`, {
      method: "POST",
      body: form,
    });
    expect(fileRes.status).toBe(201);
    const fileCall = f.gateway.last("file");
    expect(fileCall?.mentions).toEqual([MARIA]);
    expect(fileCall?.caption).toBe("Segue PDF @5511977776666");
  }, 30_000);

  test("GET /accounts/{id}/files searches WhatsApp attachments, and /drive-file + /message-file re-send natively with mentions", async () => {
    const f = await start();

    // Create a Drive document.
    const docRes = await f.owner(`/api/app/organizations/${f.orgId}/artifacts`, {
      json: {
        title: "Proposta Comercial",
        content: { kind: "document", markdown: "# Proposta\nTudo incluso." },
      },
    });
    expect(docRes.status).toBe(201);
    const doc = (await docRes.json()) as { id: string };

    // Search WhatsApp conversation files across chats.
    const filesRes = await f.owner(`${f.base}/accounts/${f.account.id}/files?q=tabela`);
    expect(filesRes.status).toBe(200);
    const found = (await filesRes.json()) as { items: { messageId: string; fileName: string; chatName: string }[] };
    expect(found.items).toHaveLength(1);
    expect(found.items[0]?.fileName).toBe("tabela-2026.pdf");
    expect(found.items[0]?.chatName).toBe("João Silva");

    // Re-send Drive file with caption + mentions.
    const driveRes = await f.owner(`${f.base}/accounts/${f.account.id}/chats/${f.groupId}/drive-file`, {
      json: { artifactId: doc.id, caption: "Proposta @5511999998888", mentions: [JOAO] },
    });
    expect(driveRes.status).toBe(201);
    expect(f.gateway.last("file")?.mentions).toEqual([JOAO]);

    // Re-send WhatsApp attachment from João's 1:1 chat into the group without downloading/uploading.
    const msgFileRes = await f.owner(`${f.base}/accounts/${f.account.id}/chats/${f.groupId}/message-file`, {
      json: {
        sourceMessageId: found.items[0]?.messageId,
        caption: "Tabela @5511977776666",
        mentions: [MARIA],
      },
    });
    expect(msgFileRes.status).toBe(201);
    const waFileCall = f.gateway.last("file");
    expect(waFileCall?.fileName).toBe("tabela-2026.pdf");
    expect(waFileCall?.mentions).toEqual([MARIA]);
  }, 30_000);

  test("POST /handoff notifies colleague without messaging WhatsApp, and POST /suggest accepts agentId", async () => {
    const f = await start();
    const colleague = await joinByInvitation(f.server, f.owner, f.orgId, "bruno@example.com", { role: "member" });
    const meRes = await colleague("/api/app/me");
    const me = (await meRes.json()) as { user: { id: string } };

    // Hand off the 1:1 chat from owner to colleague.
    const sendsBefore = f.gateway.calls.filter((c) => c.op === "send").length;
    const handoffRes = await f.owner(`${f.base}/accounts/${f.account.id}/chats/${f.dmId}/handoff`, {
      json: { toUserId: me.user.id, note: "Cliente pediu desconto anual" },
    });
    expect(handoffRes.status).toBe(200);
    expect(f.gateway.calls.filter((c) => c.op === "send").length).toBe(sendsBefore);

    // Colleague sees the notification pointing to this WhatsApp conversation.
    const notifRes = await colleague(`/api/app/organizations/${f.orgId}/notifications`);
    expect(notifRes.status).toBe(200);
    const notifBody = (await notifRes.json()) as {
      items: { kind: string; source: { accountId?: string; chatId?: string } }[];
    };
    const notice = notifBody.items.find((n) => n.kind === "whatsapp_needs_person");
    expect(notice?.source).toMatchObject({ accountId: f.account.id, chatId: f.dmId });

    // Non-manager colleague cannot hand off to someone who is not on the number.
    const outsider = await joinByInvitation(f.server, f.owner, f.orgId, "carla@example.com", { role: "member" });
    const outsiderMe = (await (await outsider("/api/app/me")).json()) as { user: { id: string } };
    const deniedRes = await colleague(`${f.base}/accounts/${f.account.id}/chats/${f.dmId}/handoff`, {
      json: { toUserId: outsiderMe.user.id },
    });
    expect(deniedRes.status).toBe(400);
    expect(await deniedRes.json()).toMatchObject({ error: { code: "whatsapp.not_on_number" } });

    // Calling a specific agent via /suggest with agentId saves SuggestionCard attributed to that agent.
    const suggestRes = await f.owner(`${f.base}/accounts/${f.account.id}/chats/${f.dmId}/suggest`, {
      json: { kind: "reply", direction: "Responda confirmando", save: true, agentId: f.agentId },
    });
    expect(suggestRes.status).toBe(200);
    const suggested = (await suggestRes.json()) as { text: string; suggestion?: { agentId: string | null } };
    expect(suggested.text).toContain("Resposta sugerida");
    expect(suggested.suggestion?.agentId).toBe(f.agentId);
  }, 30_000);
});

test("WhatsApp chat and message cursors round-trip through the app API when timestamps tie", async () => {
  const { owner, base, account, groupId, server, orgId } = await start();
  const at = new Date("2026-12-14T12:05:00Z");
  await server.db
    .update(schema.whatsappChats)
    .set({ lastAt: at })
    .where(eq(schema.whatsappChats.accountId, account.id));
  await server.db.insert(schema.whatsappMessages).values({
    orgId,
    accountId: account.id,
    chatId: groupId,
    senderJid: MARIA,
    waId: "same-time",
    fromMe: false,
    at,
    status: "received",
  });
  for (const [path, key] of [
    ["chats", "chats"],
    [`chats/${groupId}/messages`, "messages"],
  ] as const) {
    const url = `${base}/accounts/${account.id}/${path}?limit=1`;
    const get = async (before?: string) => {
      const res = await owner(before ? `${url}&before=${encodeURIComponent(before)}` : url);
      expect(res.status).toBe(200);
      return (await res.json()) as { next: string | null; chats: { id: string }[]; messages: { id: string }[] };
    };
    const a = await get();
    if (!a.next) throw Error("no continuation");
    const b = await get(a.next);
    expect(b[key]).toHaveLength(1);
    expect(a[key][0]?.id).not.toBe(b[key][0]?.id);
    expect(b.next).toBeNull();
    expect((await get(at.toISOString()))[key]).toEqual([]);
    for (const invalid of ["invalid", "0000-01-01T00:00:00Z", `${a.next}!`])
      expect((await owner(`${url}&before=${encodeURIComponent(invalid)}`)).status).toBe(400);
  }
});
