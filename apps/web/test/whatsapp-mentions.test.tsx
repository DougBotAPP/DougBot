import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type {
  ApiClient,
  Artifact,
  WhatsAppAccount,
  WhatsAppAccountFile,
  WhatsAppChat,
  WhatsAppGroupInfo,
  WhatsAppMessage,
  WhatsAppSendInput,
} from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { bubbleSegments, compileWhatsAppMentions, resolveMentionText } from "@/components/whatsapp/mentions";
import { ADA_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/**
 * WhatsApp composer @mentions (group participants, workspace agents, colleagues, files), `[[` file mentions,
 * and highlighted mentions inside conversation bubbles (issue #661).
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const id = (n: number) => `0193e0b0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ACCOUNT_ID = id(1);
const GROUP_CHAT_ID = id(2);
const JOAO_JID = "5511999998888@s.whatsapp.net";
const MARIA_JID = "5511977776666@s.whatsapp.net";
const COLLEAGUE_ID = "user-colleague-1";
const ARTIFACT_ID = id(50);
const WA_FILE_MSG_ID = id(60);

const accountOf = (over: Partial<WhatsAppAccount> = {}): WhatsAppAccount => ({
  id: ACCOUNT_ID,
  label: "Comercial",
  status: "connected",
  phone: "5511911112222",
  pushName: "Loja Doug",
  qr: null,
  people: ["user-1", COLLEAGUE_ID],
  agentId: ADA_ID,
  instructions: "",
  agentOn: false,
  agentMode: "auto",
  agentStyle: { waitSeconds: 8, pace: "natural", messages: 3, quietMinutes: 60 },
  provider: "evolution",
  autoReply: null,
  pixConfig: null,
  kanbanBoardId: null,
  unreadCount: 0,
  needsPersonCount: 0,
  suggestionsCount: 0,
  mine: true,
  manage: true,
  createdAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

const groupChatOf = (over: Partial<WhatsAppChat> = {}): WhatsAppChat => ({
  id: GROUP_CHAT_ID,
  phone: null,
  name: "Projeto Alpha",
  group: true,
  lastAt: new Date().toISOString(),
  lastText: "Oi @5511999998888",
  lastKind: "text",
  lastFromMe: false,
  lastStatus: null,
  unread: 0,
  agent: null,
  agentQuietUntil: null,
  agentNote: "",
  member: null,
  client: null,
  tags: [],
  notes: "",
  checklist: [],
  dossier: null,
  kanbanCardId: null,
  pausedUntil: null,
  awaitingReply: true,
  needsPerson: false,
  suggestion: null,
  ...over,
});

const groupInfoFixture: WhatsAppGroupInfo = {
  supported: true,
  subject: "Projeto Alpha",
  description: "",
  participants: [
    {
      jid: JOAO_JID,
      lid: null,
      phone: "5511999998888",
      name: "João Silva",
      isAdmin: true,
      isSuperAdmin: false,
      member: null,
    },
    {
      jid: MARIA_JID,
      lid: null,
      phone: "5511977776666",
      name: "Maria Souza",
      isAdmin: false,
      isSuperAdmin: false,
      member: null,
    },
  ],
  config: {
    chatId: GROUP_CHAT_ID,
    accountId: ACCOUNT_ID,
    configured: false,
    autopilotMode: "off",
    triggerMode: "mention",
    senderPolicy: "anyone",
    allowedSenderJids: [],
    agentId: null,
    linkedChannelId: null,
    instructions: "",
    quietMinutes: null,
    updatedAt: null,
    canEdit: true,
  },
};

const driveArtifact: Artifact = {
  id: ARTIFACT_ID,
  channelId: null,
  threadId: null,
  folderId: null,
  title: "Proposta Comercial.pdf",
  kind: "document",
  inDrive: true,
  canEdit: true,
  untrusted: false,
  audience: { kind: "workspace" },
  version: 1,
  createdBy: { type: "agent", id: ADA_ID },
  updatedBy: { type: "agent", id: ADA_ID },
  createdAt: "2026-12-14T10:00:00.000Z",
  updatedAt: "2026-12-14T10:00:00.000Z",
};

const waAccountFile: WhatsAppAccountFile = {
  messageId: WA_FILE_MSG_ID,
  chatId: id(99),
  chatName: "Cliente Antigo",
  kind: "document",
  fileName: "tabela-precos.pdf",
  mimeType: "application/pdf",
  caption: "Tabela atualizada",
  at: "2026-12-14T09:00:00.000Z",
};

describe("pure mention helpers", () => {
  test("compileWhatsAppMentions replaces picked display names with @digits and collects unique JIDs", () => {
    const res = compileWhatsAppMentions(
      "Oi @João Silva e @5511977776666, tudo bem?",
      [{ token: "João Silva", jid: JOAO_JID }],
      [
        { jid: JOAO_JID, phone: "5511999998888", name: "João Silva" },
        { jid: MARIA_JID, phone: "5511977776666", name: "Maria Souza" },
      ],
    );
    expect(res.text).toBe("Oi @5511999998888 e @5511977776666, tudo bem?");
    expect(res.mentions).toEqual([JOAO_JID, MARIA_JID]);
  });

  test("bubbleSegments highlights mentions with resolved names, preserves links, and marks isMe", () => {
    const segs = bubbleSegments("Oi @5511999998888 e @5511911112222 veja https://example.com/@user", [
      { jid: JOAO_JID, phone: "5511999998888", name: "João Silva", isMe: false },
      { jid: "5511911112222@s.whatsapp.net", phone: "5511911112222", name: "Loja Doug", isMe: true },
    ]);
    expect(segs).toEqual([
      { kind: "text", text: "Oi " },
      { kind: "mention", text: "@João Silva", isMe: false, jid: JOAO_JID },
      { kind: "text", text: " e " },
      { kind: "mention", text: "@Loja Doug", isMe: true, jid: "5511911112222@s.whatsapp.net" },
      { kind: "text", text: " veja " },
      { kind: "link", text: "https://example.com/@user", href: "https://example.com/@user" },
    ]);
  });

  test("handles special characters in names, LID-only participants, and resolves mention quotes", () => {
    const lidJid = "123456789012345@lid";
    const compiled = compileWhatsAppMentions(
      "Fala @João (Vendas) e @Ana [Ops]!",
      [
        { token: "João (Vendas)", jid: JOAO_JID },
        { token: "Ana [Ops]", jid: lidJid },
      ],
      [{ jid: lidJid, lid: lidJid, phone: null, name: "Ana [Ops]" }],
    );
    expect(compiled.text).toBe("Fala @5511999998888 e @123456789012345!");
    expect(compiled.mentions).toEqual([JOAO_JID, lidJid]);

    const readable = resolveMentionText(
      "Oi @5511999998888 e @123456789012345, fechamos?",
      [{ jid: JOAO_JID, phone: "5511999998888", name: "João (Vendas)", isMe: false }],
      [{ jid: lidJid, lid: lidJid, phone: null, name: "Ana [Ops]" }],
    );
    expect(readable).toBe("Oi @João (Vendas) e @Ana [Ops], fechamos?");
  });
});

async function openGroupWhatsApp() {
  const sentTexts: WhatsAppSendInput[] = [];
  const sentDrive: { chatId: string; artifactId: string; caption?: string; mentions?: string[] }[] = [];
  const sentWaFiles: { chatId: string; sourceMessageId: string; caption?: string; mentions?: string[] }[] = [];
  const suggested: { chatId: string; kind: string; direction?: string; save?: boolean; agentId?: string }[] = [];
  const handoffs: { chatId: string; toUserId: string; note?: string }[] = [];

  const state = seedState();
  state.members.push({
    userId: COLLEAGUE_ID,
    name: "Bruno Costa",
    handle: "bruno",
    email: "bruno@example.com",
    role: "member",
    image: null,
    timezone: "America/Sao_Paulo",
    roleIds: [],
    joinedAt: "2026-12-01T10:00:00.000Z",
  });

  const messages: WhatsAppMessage[] = [
    {
      id: id(101),
      chatId: GROUP_CHAT_ID,
      fromMe: false,
      senderName: "Maria Souza",
      senderPhone: "5511977776666",
      kind: "text",
      body: "Oi @5511999998888 e @5511911112222, fechamos?",
      replyToId: null,
      media: null,
      file: false,
      status: "received",
      sentByUserId: null,
      sentByAgentId: null,
      mentions: [
        { jid: JOAO_JID, phone: "5511999998888", name: "João Silva", isMe: false },
        { jid: "5511911112222@s.whatsapp.net", phone: "5511911112222", name: "Loja Doug", isMe: true },
      ],
      at: "2026-12-14T13:55:00.000Z",
    },
  ];

  const base = createFakeApi(state);
  const chat = groupChatOf();
  const account = accountOf();

  const api: ApiClient = {
    ...base,
    artifacts: {
      ...base.artifacts,
      page: async () => ({ artifacts: [driveArtifact], nextCursor: null }),
    },
    whatsapp: {
      overview: async () => ({ on: true, qr: true, manage: true, accounts: [account] }),
      connect: async () => account,
      reconnect: async () => account,
      update: async () => account,
      remove: async () => ({ removed: true, leftover: null }),
      chats: async () => ({ chats: [chat], next: null }),
      messages: async () => ({ chat, messages, next: null }),
      send: async (_orgId, _accId, input) => {
        sentTexts.push(input);
        return { chatId: GROUP_CHAT_ID };
      },
      read: async () => ({ read: 0 }),
      typing: async () => ({ told: true }),
      sendFile: async () => ({ chatId: GROUP_CHAT_ID, kind: "document", why: null, messageId: id(300) }),
      react: async () => ({ emoji: "" }),
      deleteMessage: async () => ({ deleted: true }),
      forward: async () => ({ chatIds: [] }),
      stickers: async () => ({ stickers: [] }),
      sendSticker: async () => ({ chatId: GROUP_CHAT_ID }),
      olderHistory: async () => ({ asked: 0 }),
      chatAgent: async () => ({ on: true }),
      chatContact: async () => ({ member: null, client: null }),
      groupConfig: async () => groupInfoFixture.config,
      groupInfo: async () => groupInfoFixture,
      clients: async () => ({ clients: [] }),
      voices: async () => ({ on: false, default: "", voices: [] }),
      brain: async () => {
        throw new Error("unused");
      },
      setBrain: async () => {
        throw new Error("unused");
      },
      clearBrain: async () => {
        throw new Error("unused");
      },
      draftInstructions: async () => ({ heard: "", instructions: "" }),
      accountFiles: async () => ({ items: [waAccountFile] }),
      sendDriveFile: async (_orgId, _accId, chatId, input) => {
        sentDrive.push({ chatId, ...input });
        return { chatId, kind: "document", messageId: id(301) };
      },
      sendMessageFile: async (_orgId, _accId, chatId, input) => {
        sentWaFiles.push({ chatId, ...input });
        return { chatId, kind: "document", why: null, messageId: id(302) };
      },
      suggestReply: async (_orgId, _accId, chatId, input) => {
        suggested.push({ chatId, ...input });
        return { text: "Oi! Vamos fechar sim." };
      },
      handoff: async (_orgId, _accId, chatId, input) => {
        handoffs.push({ chatId, ...input });
        return { chatId, toUserId: input.toUserId };
      },
    },
  };

  await renderApp(`/org/${ORG_ID}/whatsapp?account=${ACCOUNT_ID}&chat=${GROUP_CHAT_ID}`, { api });
  await settle();
  const box = screen().getByLabelText("Mensagem") as HTMLTextAreaElement;
  return { box, sentTexts, sentDrive, sentWaFiles, suggested, handoffs };
}

describe("WhatsApp composer mentions, files and bubble highlights", () => {
  test("highlights received mentions in bubbles with resolved names and marks self mention", async () => {
    await openGroupWhatsApp();
    const joaoMention = screen().getByText("@João Silva");
    expect(joaoMention.className).toContain("wa-mention");
    expect(joaoMention.getAttribute("data-me")).toBeNull();

    const selfMention = screen().getByText("@Loja Doug");
    expect(selfMention.className).toContain("wa-mention");
    expect(selfMention.getAttribute("data-me")).toBe("true");
  });

  test("typing @ in a group lists participants, agents, colleagues and files, and sends real mentionedJid for participants", async () => {
    const { box, sentTexts } = await openGroupWhatsApp();

    await act(async () => {
      fireEvent.change(box, { target: { value: "Oi @", selectionStart: 4, selectionEnd: 4 } });
    });

    const list = screen().getByRole("listbox", { name: "Pessoas, agentes e arquivos" });
    expect(within(list).getByText("Participantes do grupo")).toBeTruthy();
    expect(within(list).getByText("Agentes")).toBeTruthy();
    expect(within(list).getByText("Equipe")).toBeTruthy();
    expect(within(list).getByText("Arquivos")).toBeTruthy();
    expect(within(list).getByText("João Silva")).toBeTruthy();
    expect(within(list).getByText("Ada")).toBeTruthy();
    expect(within(list).getByText("Bruno Costa")).toBeTruthy();
    expect(within(list).getByText("Proposta Comercial.pdf")).toBeTruthy();
    expect(within(list).getByText("tabela-precos.pdf")).toBeTruthy();

    // Pick João Silva (first option) via Enter.
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    expect(box.value).toBe("Oi @João Silva ");

    // Finish typing and send.
    await act(async () => {
      fireEvent.change(box, {
        target: { value: "Oi @João Silva tudo bem?", selectionStart: 24, selectionEnd: 24 },
      });
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    await settle();

    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toMatchObject({
      chatId: GROUP_CHAT_ID,
      text: "Oi @5511999998888 tudo bem?",
      mentions: [JOAO_JID],
    });
  });

  test("picking a workspace agent from @ calls suggestReply internally without sending to WhatsApp", async () => {
    const { box, sentTexts, suggested } = await openGroupWhatsApp();

    await act(async () => {
      fireEvent.change(box, { target: { value: "@ada", selectionStart: 4, selectionEnd: 4 } });
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });

    // @ada token consumed; internal bar shown.
    expect(box.value).toBe("");
    expect(screen().getByText("Pedir resposta para Ada")).toBeTruthy();

    await act(async () => {
      fireEvent.change(box, {
        target: { value: "confirma a entrega sexta", selectionStart: 24, selectionEnd: 24 },
      });
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    await settle();

    expect(sentTexts).toHaveLength(0);
    expect(suggested).toEqual([
      {
        chatId: GROUP_CHAT_ID,
        kind: "reply",
        direction: "confirma a entrega sexta",
        save: true,
        agentId: ADA_ID,
      },
    ]);
  });

  test("picking a colleague from @ hands off internally without sending to WhatsApp", async () => {
    const { box, sentTexts, handoffs } = await openGroupWhatsApp();

    await act(async () => {
      fireEvent.change(box, { target: { value: "@bruno", selectionStart: 6, selectionEnd: 6 } });
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });

    expect(box.value).toBe("");
    expect(screen().getByText("Passar conversa para Bruno Costa")).toBeTruthy();

    await act(async () => {
      fireEvent.change(box, {
        target: { value: "pode assumir o fechamento?", selectionStart: 26, selectionEnd: 26 },
      });
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    await settle();

    expect(sentTexts).toHaveLength(0);
    expect(handoffs).toEqual([
      {
        chatId: GROUP_CHAT_ID,
        toUserId: COLLEAGUE_ID,
        note: "pode assumir o fechamento?",
      },
    ]);
  });

  test("typing [[ attaches Drive and WhatsApp conversation files and sends them natively", async () => {
    const { box, sentDrive, sentWaFiles } = await openGroupWhatsApp();

    // Pick Drive file via [[
    await act(async () => {
      fireEvent.change(box, { target: { value: "[[proposta", selectionStart: 10, selectionEnd: 10 } });
    });
    const list = screen().getByRole("listbox", { name: "Arquivos do workspace e das conversas" });
    expect(within(list).getByText("Proposta Comercial.pdf")).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    expect(box.value).toBe("");
    expect(screen().getByText("Proposta Comercial.pdf")).toBeTruthy();

    // Also pick a WhatsApp conversation attachment via [[
    await act(async () => {
      fireEvent.change(box, { target: { value: "[[tabela", selectionStart: 8, selectionEnd: 8 } });
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    expect(screen().getByText("tabela-precos.pdf")).toBeTruthy();

    // The caption goes with the new first file, even across sources.
    await act(async () => {
      fireEvent.click(screen().getByRole("button", { name: "Mover para a direita" }));
    });
    await act(async () => {
      fireEvent.change(box, { target: { value: "Seguem os dois arquivos", selectionStart: 23, selectionEnd: 23 } });
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    await settle();

    expect(sentDrive).toHaveLength(1);
    expect(sentDrive[0]).toMatchObject({
      chatId: GROUP_CHAT_ID,
      artifactId: ARTIFACT_ID,
    });
    expect(sentDrive[0]?.caption).toBeUndefined();
    expect(sentWaFiles).toHaveLength(1);
    expect(sentWaFiles[0]).toMatchObject({
      chatId: GROUP_CHAT_ID,
      sourceMessageId: WA_FILE_MSG_ID,
      caption: "Seguem os dois arquivos",
    });
  });

  test("1:1 chat hides group participants section, supports @ Arquivos and mouse-click selection, and handles worst-case long names", async () => {
    const sentDrive: { chatId: string; artifactId: string; caption?: string }[] = [];
    const dmId = id(202);
    const longFileId = id(203);
    const state = seedState();
    state.members.push({
      userId: COLLEAGUE_ID,
      name: "Bruno Costa Sobrenome Muito Longo de Oliveira",
      handle: "bruno",
      email: "bruno@example.com",
      role: "member",
      image: null,
      timezone: "America/Sao_Paulo",
      roleIds: [],
      joinedAt: "2026-12-01T10:00:00.000Z",
    });
    const base = createFakeApi(state);
    const account = accountOf();
    const dmChat = groupChatOf({ id: dmId, group: false, phone: "5511988887777", name: "Cliente Individual" });
    const longArtifact: Artifact = {
      ...driveArtifact,
      id: longFileId,
      title: "Relatorio_Trimestral_Consolidado_Operacoes_2026_Revisao_Final_Aprovada.pdf",
    };

    const api: ApiClient = {
      ...base,
      artifacts: {
        ...base.artifacts,
        page: async () => ({ artifacts: [longArtifact], nextCursor: null }),
      },
      whatsapp: {
        overview: async () => ({ on: true, qr: true, manage: true, accounts: [account] }),
        connect: async () => account,
        reconnect: async () => account,
        update: async () => account,
        remove: async () => ({ removed: true, leftover: null }),
        chats: async () => ({ chats: [dmChat], next: null }),
        messages: async () => ({
          chat: dmChat,
          messages: [
            {
              id: id(210),
              chatId: dmId,
              fromMe: false,
              senderName: "Cliente Individual",
              senderPhone: "5511988887777",
              kind: "text",
              body: "Pode me mandar o relatório completo?",
              replyToId: null,
              media: null,
              file: false,
              status: "received",
              sentByUserId: null,
              sentByAgentId: null,
              mentions: [],
              at: "2026-12-14T14:00:00.000Z",
            },
          ],
          next: null,
        }),
        send: async () => ({ chatId: dmId }),
        read: async () => ({ read: 0 }),
        typing: async () => ({ told: true }),
        sendFile: async () => ({ chatId: dmId, kind: "document", why: null, messageId: id(310) }),
        react: async () => ({ emoji: "" }),
        deleteMessage: async () => ({ deleted: true }),
        forward: async () => ({ chatIds: [] }),
        stickers: async () => ({ stickers: [] }),
        sendSticker: async () => ({ chatId: dmId }),
        olderHistory: async () => ({ asked: 0 }),
        chatAgent: async () => ({ on: true }),
        chatContact: async () => ({ member: null, client: null }),
        clients: async () => ({ clients: [] }),
        voices: async () => ({ on: false, default: "", voices: [] }),
        brain: async () => {
          throw new Error("unused");
        },
        setBrain: async () => {
          throw new Error("unused");
        },
        clearBrain: async () => {
          throw new Error("unused");
        },
        draftInstructions: async () => ({ heard: "", instructions: "" }),
        accountFiles: async () => ({ items: [] }),
        sendDriveFile: async (_orgId, _accId, chatId, input) => {
          sentDrive.push({ chatId, ...input });
          return { chatId, kind: "document", messageId: id(311) };
        },
        sendMessageFile: async () => ({ chatId: dmId, kind: "document", why: null, messageId: id(312) }),
        suggestReply: async () => ({ text: "Claro!" }),
        handoff: async (_orgId, _accId, chatId, input) => ({ chatId, toUserId: input.toUserId }),
      },
    };

    await renderApp(`/org/${ORG_ID}/whatsapp?account=${ACCOUNT_ID}&chat=${dmId}`, { api });
    await settle();
    const box = screen().getByLabelText("Mensagem") as HTMLTextAreaElement;

    await act(async () => {
      fireEvent.change(box, { target: { value: "Oi @", selectionStart: 4, selectionEnd: 4 } });
    });

    const list = screen().getByRole("listbox", { name: "Pessoas, agentes e arquivos" });
    expect(within(list).queryByText("Participantes do grupo")).toBeNull();
    expect(within(list).getByText("Agentes")).toBeTruthy();
    expect(within(list).getByText("Equipe")).toBeTruthy();
    expect(within(list).getByText("Arquivos")).toBeTruthy();

    // Pick the long file from @ -> Arquivos by mouse click!
    const fileOption = within(list).getByText(longArtifact.title);
    await act(async () => {
      fireEvent.mouseDown(fileOption);
      fireEvent.click(fileOption);
    });
    expect(box.value).toBe("Oi ");
    expect(screen().getByText(longArtifact.title)).toBeTruthy();

    // Send with the remaining text as caption.
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    await settle();

    expect(sentDrive).toHaveLength(1);
    expect(sentDrive[0]).toMatchObject({
      chatId: dmId,
      artifactId: longFileId,
      caption: "Oi",
    });
  });
});
