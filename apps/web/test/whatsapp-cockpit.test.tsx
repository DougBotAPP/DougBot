import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type {
  ApiClient,
  WhatsAppAccount,
  WhatsAppAccountPatch,
  WhatsAppChat,
  WhatsAppChatDetails,
  WhatsAppMessage,
  WhatsAppQuickReply,
} from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { fillQuickReply, parsePixAmount, quickReplyFor } from "@/components/whatsapp/composer-rules";
import { ADA_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/**
 * The WhatsApp screen beside the conversation itself (docs/adr/doug-0001-whatsapp-numbers.md): the list's filters, the
 * agent's pause, the contact's panel, what the composer writes for a person, what a bubble says of a charge, a
 * failure or a recording, the number's rules and how it is connected.
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const id = (n: number) => `0193e0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ACCOUNT_ID = id(1);
const CHAT_ID = id(2);

const accountOf = (over: Partial<WhatsAppAccount> = {}): WhatsAppAccount => ({
  id: ACCOUNT_ID,
  label: "Comercial",
  status: "connected",
  phone: "5511911112222",
  pushName: "Loja",
  qr: null,
  people: [],
  agentId: null,
  instructions: "Seja breve.",
  agentOn: false,
  agentMode: "auto",
  agentStyle: { waitSeconds: 8, pace: "natural", messages: 3, quietMinutes: 60 },
  provider: "evolution",
  autoReply: null,
  pixConfig: { key: "a@b.com", merchantName: "Loja", city: "Recife" },
  kanbanBoardId: null,
  unreadCount: 0,
  needsPersonCount: 0,
  suggestionsCount: 0,
  mine: true,
  manage: true,
  createdAt: "2026-11-20T10:00:00.000Z",
  ...over,
});

const chatOf = (over: Partial<WhatsAppChat> = {}): WhatsAppChat => ({
  id: CHAT_ID,
  phone: "5511988887777",
  name: "Cliente Exemplo",
  group: false,
  lastAt: new Date().toISOString(),
  lastText: "oi",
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
  awaitingReply: false,
  needsPerson: false,
  suggestion: null,
  ...over,
});

let serial = 100;
const message = (over: Partial<WhatsAppMessage> = {}): WhatsAppMessage => ({
  id: id(serial++),
  chatId: CHAT_ID,
  fromMe: false,
  senderName: "Cliente",
  senderPhone: "5511988887777",
  kind: "text",
  body: "oi",
  replyToId: null,
  media: null,
  file: false,
  status: over.fromMe ? "sent" : "received",
  sentByUserId: null,
  sentByAgentId: null,
  at: new Date(Date.now() - 30 * 60_000).toISOString(),
  ...over,
});

const replyOf = (over: Partial<WhatsAppQuickReply> = {}): WhatsAppQuickReply => ({
  id: id(800),
  accountId: ACCOUNT_ID,
  shortcut: "preco",
  title: "Preço",
  body: "Oi, {nome}! O plano custa R$ 100.",
  createdBy: null,
  createdAt: "2026-11-20T10:00:00.000Z",
  ...over,
});

interface Setup {
  account?: Partial<WhatsAppAccount>;
  chat?: Partial<WhatsAppChat>;
  chats?: WhatsAppChat[];
  messages?: WhatsAppMessage[];
  replies?: WhatsAppQuickReply[];
  portalWork?: WhatsAppChatDetails["portalWork"];
  /** The conversation is open (default) or only the list. */
  open?: boolean;
  dossier?: boolean;
  /** What a test changes of the number's fake API. */
  over?: Record<string, unknown>;
}

/** The app on the WhatsApp screen, over a number that keeps what it is told and writes down every call. */
async function go(setup: Setup = {}) {
  const api = createFakeApi(seedState());
  const calls: [string, ...unknown[]][] = [];
  const of = (name: string) => calls.filter((call) => call[0] === name).map((call) => call.slice(1));
  const note = (...call: [string, ...unknown[]]) => void calls.push(call);
  const board = await api.kanban.create(ORG_ID, { name: "Vendas", lists: ["Novo", "Fechando"] });

  let account = accountOf(setup.account);
  let chat = chatOf(setup.chat);
  let messages = setup.messages ?? [message()];
  let replies = setup.replies ?? [replyOf()];
  let cardId: string | null = null;

  const details = async (): Promise<WhatsAppChatDetails> => {
    const now = await api.kanban.get(ORG_ID, board.id);
    const card = now.lists.flatMap((list) => list.cards).find((one) => one.id === cardId);
    return {
      chat,
      portalWork: setup.portalWork ?? [],
      kanbanCard: card
        ? {
            id: card.id,
            boardId: board.id,
            listId: card.listId,
            listName: now.lists.find((list) => list.id === card.listId)?.name ?? "",
            title: card.title,
            due: null,
            done: card.done,
          }
        : null,
      kanbanBoard: card
        ? { id: board.id, name: now.name, lists: now.lists.map((list) => ({ id: list.id, name: list.name })) }
        : null,
      mediaCounts: { media: 1, docs: 1, links: 1 },
    };
  };
  const media = {
    media: [
      message({ kind: "image", file: true, media: { mimeType: "image/jpeg", fileName: "a.jpg", seconds: null } }),
    ],
    docs: [
      message({
        kind: "document",
        file: true,
        media: { mimeType: "application/pdf", fileName: "contrato.pdf", seconds: null },
      }),
    ],
    links: [message({ body: "veja https://exemplo.com/proposta." })],
  };

  (api as { whatsapp?: unknown }).whatsapp = {
    overview: async () => ({ on: true, manage: account.manage, accounts: [account] }),
    chats: async (_o: string, _a: string, _before?: string, options?: unknown) => {
      note("chats", options);
      return { chats: setup.chats ?? [chat], next: null };
    },
    messages: async () => ({ chat, messages: [...messages].reverse(), next: null }),
    stickers: async () => ({ stickers: [] }),
    clients: async () => ({ clients: ["acme"] }),
    read: async () => ({ read: 0 }),
    typing: async () => ({ told: true }),
    voices: async () => ({ on: true, default: "v1", voices: [] }),
    brain: async () => {
      throw new Error("no brain here");
    },
    send: async (_o: string, _a: string, input: unknown) => {
      note("send", input);
      return { chatId: CHAT_ID };
    },
    update: async (_o: string, _a: string, patch: WhatsAppAccountPatch) => {
      note("update", patch);
      account = { ...account, ...(patch as Partial<WhatsAppAccount>) };
      return account;
    },
    chatAgent: async (_o: string, _a: string, _c: string, on: boolean, pauseMinutes?: number | null) => {
      note("chatAgent", on, pauseMinutes);
      const pausedUntil = pauseMinutes ? new Date(Date.now() + pauseMinutes * 60_000).toISOString() : null;
      chat = { ...chat, agent: on ? "on" : pausedUntil ? "quiet" : "off", pausedUntil, agentQuietUntil: pausedUntil };
      return { on, pausedUntil };
    },
    chatDetails: details,
    updateChatMeta: async (_o: string, _a: string, _c: string, patch: Partial<WhatsAppChat>) => {
      note("meta", patch);
      chat = { ...chat, ...patch };
      return chat;
    },
    chatMedia: async (_o: string, _a: string, _c: string, tab: keyof typeof media) => ({ items: media[tab] }),
    createKanbanCard: async (_o: string, _a: string, _c: string, input: { listId: string; title: string }) => {
      note("createCard", input);
      const card = await api.kanban.createCard(ORG_ID, board.id, { listId: input.listId, title: input.title });
      cardId = card.id;
      return { id: card.id, boardId: board.id, listId: card.listId, title: card.title, due: null, done: false };
    },
    generateDossier: async () => {
      note("dossier");
      const dossier = {
        summary: "Quer um site novo",
        pain: "O atual não vende",
        urgency: "high" as const,
        nextStep: "Mandar proposta",
        dealValue: 1500,
        origin: null,
      };
      chat = { ...chat, dossier };
      return { dossier };
    },
    suggestReply: async (_o: string, _a: string, _c: string, input: { kind: string; save?: boolean }) => {
      note("suggest", input);
      const text = input.kind === "reply" ? "Mando a proposta hoje." : "Conseguiu ver a proposta?";
      if (input.save) {
        const suggestion = {
          id: id(888),
          agentId: ADA_ID,
          messages: [text],
          forMessageId: messages.at(-1)?.id ?? null,
          action: "reply" as const,
          note: "",
          createdAt: "2026-12-06T12:00:00.000Z",
        };
        chat = { ...chat, suggestion };
        return { text, suggestion };
      }
      return { text };
    },
    sendSuggestion: async (_o: string, _a: string, _c: string, input: unknown) => {
      note("sendSuggestion", input);
      chat = { ...chat, suggestion: null };
      return { chatId: CHAT_ID, sentCount: 1, messageIds: [id(905)] };
    },
    dismissSuggestion: async () => {
      note("dismissSuggestion");
      chat = { ...chat, suggestion: null };
      return { dismissed: true };
    },
    sendDriveFile: async (_o: string, _a: string, _c: string, input: { artifactId: string }) => {
      note("drive", input);
      return { chatId: CHAT_ID, kind: "document", messageId: id(900) };
    },
    sendPix: async (_o: string, _a: string, _c: string, input: unknown) => {
      note("pix", input);
      return { chatId: CHAT_ID, messageId: id(901), pix: {} };
    },
    sendVoiceText: async (_o: string, _a: string, _c: string, input: unknown) => {
      note("voice", input);
      return { chatId: CHAT_ID, messageId: id(902) };
    },
    quickReplies: async () => ({ replies }),
    createQuickReply: async (_o: string, input: { shortcut: string; title: string; body: string }) => {
      note("createReply", input);
      const made = replyOf({ ...input, id: id(801) });
      replies = [...replies, made];
      return made;
    },
    updateQuickReply: async () => replyOf(),
    deleteQuickReply: async (_o: string, replyId: string) => {
      note("deleteReply", replyId);
      replies = replies.filter((reply) => reply.id !== replyId);
      return { deleted: true };
    },
    retryMessage: async (_o: string, _a: string, messageId: string) => {
      note("retry", messageId);
      messages = messages.map((m) => (m.id === messageId ? { ...m, status: "sent" as const, errorText: null } : m));
      return { id: messageId, chatId: CHAT_ID, status: "sent" };
    },
    transcribeMessage: async (_o: string, _a: string, messageId: string) => {
      note("transcribe", messageId);
      messages = messages.map((m) => (m.id === messageId ? { ...m, body: "quero um orçamento" } : m));
      return { text: "quero um orçamento" };
    },
    simulate: async (_o: string, _a: string, input: unknown) => {
      note("simulate", input);
      return { source: "rule", ruleKind: "away", messages: ["Estamos fechados."] };
    },
    connectMeta: async (_o: string, input: unknown) => {
      note("connectMeta", input);
      return { account, webhookPath: "/api/webhooks/whatsapp-meta/segredo", verifyToken: "token-de-verificacao" };
    },
    draftInstructions: async (_o: string, _a: string, input: unknown) => {
      note("draft", input);
      return { heard: "", instructions: "Seja breve e sempre ofereça a proposta." };
    },
    ...setup.over,
  } as unknown as ApiClient["whatsapp"];

  if (setup.dossier) localStorage.setItem("dougbot.wa.dossier", "1");
  const query = setup.open === false ? "" : `&chat=${CHAT_ID}`;
  const app = await renderApp(`/org/${ORG_ID}/whatsapp?account=${ACCOUNT_ID}${query}`, { api });
  await settle(12);
  return { ...app, api, of, board };
}

const click = async (el: Element) => {
  await act(async () => void fireEvent.click(el));
  await settle(8);
};
const type = async (el: Element, value: string) => {
  await act(async () => void fireEvent.change(el, { target: { value } }));
  await settle(3);
};
const press = async (el: Element, key: string) => {
  await act(async () => void fireEvent.keyDown(el, { key }));
  await settle(8);
};
const button = (name: string | RegExp, scope = screen()) => scope.getByRole("button", { name });
const menu = async (trigger: HTMLElement, item: string) => {
  trigger.focus();
  await press(trigger, "Enter");
  await click(screen().getByRole("menuitem", { name: item }));
};
const choose = async (field: HTMLElement, option: string) => {
  field.focus();
  await press(field, "Enter");
  await click(screen().getByRole("option", { name: option }));
};
const composer = () => document.querySelector(".wa-conv__foot textarea") as HTMLTextAreaElement;
const panel = () => within(screen().getByRole("complementary", { name: "Prontuário" }));
const dialog = (name: string) => within(screen().getByRole("dialog", { name }));
const names = () => [...document.querySelectorAll(".wa-chat__name")].map((el) => el.textContent);
const rowOf = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".wa-chat")].find(
    (el) => el.querySelector(".wa-chat__name")?.textContent === name,
  ) as HTMLElement;
const bubble = (messageId: string) => document.querySelector(`[data-msg-id="${messageId}"]`) as HTMLElement;

/** The browser's clipboard, writing down what is copied. */
function clipboard() {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
  return copied;
}

const LIST: WhatsAppChat[] = [
  chatOf({ id: id(11), name: "Ana", agent: "person", needsPerson: true, tags: ["VIP", "Lead", "Terceira"] }),
  chatOf({ id: id(12), name: "Beto", unread: 3, awaitingReply: true }),
  chatOf({ id: id(13), name: "Caio", awaitingReply: true }),
  chatOf({ id: id(14), name: "Dani", client: "acme", lastFromMe: true, lastStatus: "read" }),
  chatOf({ id: id(15), name: "Equipe", group: true, lastFromMe: true, lastStatus: "failed", phone: null }),
  // The agent is off here since it left the conversation to a person: it still waits for one.
  chatOf({ id: id(16), name: "Fábio", agent: null, needsPerson: true, lastFromMe: true, lastStatus: "sent" }),
];

describe("the conversations' list", () => {
  test("each filter keeps its own, asks the server for it, and the rows say how each stands", async () => {
    const app = await go({ chats: LIST, open: false, account: { needsPersonCount: 2, unreadCount: 3 } });
    const filters = within(screen().getByRole("group", { name: "Filtrar conversas" }));
    const pick = (name: RegExp) => click(filters.getByRole("button", { name }));
    expect(names()).toHaveLength(6);
    expect(filters.getByRole("button", { name: /^Sua vez/ }).textContent).toBe("Sua vez2");
    for (const [label, kept] of [
      [/^Sua vez/, ["Ana", "Fábio"]],
      [/^Não lidas/, ["Beto"]],
      [/^Aguardando/, ["Ana", "Beto", "Caio"]],
      [/^Clientes/, ["Dani"]],
      [/^Grupos/, ["Equipe"]],
      [/^Todas/, ["Ana", "Beto", "Caio", "Dani", "Equipe", "Fábio"]],
    ] as const) {
      await pick(label);
      expect(names()).toEqual([...kept]);
    }
    expect(app.of("chats").map(([options]) => (options as { filter?: string } | undefined)?.filter)).toContain(
      "awaiting_reply",
    );

    const tick = (name: string) => rowOf(name).querySelector(".wa-chat__tick")?.getAttribute("data-status");
    expect([tick("Dani"), tick("Equipe"), tick("Fábio"), tick("Beto")]).toEqual(["read", "failed", "sent", undefined]);
    expect([...rowOf("Ana").querySelectorAll(".wa-chat__tag")].map((el) => el.textContent)).toEqual(["VIP", "Lead"]);
    expect(rowOf("Ana").textContent).toContain("Sua vez");
    expect(rowOf("Ana").textContent).not.toContain("Aguardando");
    expect(rowOf("Caio").textContent).toContain("Aguardando");
  });

  test("what the server found in a message isn't searched again by the list", async () => {
    await go({
      open: false,
      over: {
        chats: async (_o: string, _a: string, _b: string | undefined, options?: { q?: string }) => ({
          chats: options?.q ? [chatOf({ name: "Ana", lastText: "até amanhã" })] : [chatOf({ name: "Beto" })],
          next: null,
        }),
      },
    });
    await type(screen().getByRole("searchbox", { name: "Buscar conversas" }), "orçamento");
    await act(() => Bun.sleep(320));
    await settle(8);
    expect(names()).toEqual(["Ana"]);
  });
});

describe("the agent in one conversation", () => {
  test("paused for an hour, turned off, and given back", async () => {
    const app = await go({ account: { agentId: ADA_ID, agentOn: true }, chat: { agent: "on" } });
    const trigger = () => button("Agente respondendo esta conversa");
    await menu(trigger(), "Pausar 1h");
    expect(trigger().textContent).toContain("IA em pausa até");
    await menu(trigger(), "Desligar nesta conversa");
    expect(trigger().textContent).toContain("IA desligada");
    await menu(trigger(), "Devolver para IA agora");
    expect(trigger().textContent).toContain("IA ativa");
    expect(app.of("chatAgent")).toEqual([
      [false, 60],
      [false, undefined],
      [true, undefined],
    ]);
  });

  test("an older server offers no timed pause, which it would take as off for good", async () => {
    const old = chatOf({ agent: "on" });
    delete old.pausedUntil;
    await go({
      account: { agentId: ADA_ID, agentOn: true },
      over: { messages: async () => ({ chat: old, messages: [], next: null }) },
    });
    const trigger = button("Agente respondendo esta conversa");
    trigger.focus();
    await press(trigger, "Enter");
    expect(screen().queryByRole("menuitem", { name: "Pausar 1h" })).toBeNull();
    expect(screen().getByRole("menuitem", { name: "Desligar nesta conversa" })).toBeTruthy();
  });
});

describe("the contact's panel", () => {
  test("a client's work reads in words and goes into the composer without being sent", async () => {
    const app = await go({
      dossier: true,
      chat: { client: "acme" },
      portalWork: [{ id: "p1", title: "Reel de dezembro", status: "approval", type: "reel" }],
    });
    expect(panel().getByText("Aguardando aprovação")).toBeTruthy();
    await click(button("Inserir resumo no chat", panel()));
    expect(composer().value).toBe("Status no portal (acme):\n• Reel de dezembro (Reel) — Aguardando aprovação");
    expect(app.of("send")).toEqual([]);
  });

  test("makes a card on a board and moves it along", async () => {
    const app = await go({ dossier: true });
    await click(button("Criar card no Kanban", panel()));
    expect(app.of("createCard")).toMatchObject([[{ boardId: app.board.id, title: "Cliente Exemplo" }]]);
    await choose(panel().getByRole("combobox", { name: "Etapa" }), "Fechando");
    const moved = await app.api.kanban.get(ORG_ID, app.board.id);
    expect(moved.lists.map((list) => list.cards.length)).toEqual([0, 1]);
    expect(panel().getByRole("combobox", { name: "Etapa" }).textContent).toContain("Fechando");
  });

  test("reads the conversation, keeps tags, notes and a checklist, and lists what was shared", async () => {
    const app = await go({ dossier: true });
    await click(panel().getAllByRole("button", { name: "Gerar leitura" })[0] as HTMLElement);
    expect(panel().getByText("Quer um site novo")).toBeTruthy();
    expect(panel().getByText("Urgência: Alta")).toBeTruthy();
    expect(panel().getByText(/1\.500,00/)).toBeTruthy();

    const tag = () => panel().getByRole("textbox", { name: "Adicionar etiqueta…" });
    await type(tag(), "VIP");
    await press(tag(), "Enter");
    await type(tag(), "Lead");
    await press(tag(), "Enter");
    await click(button("Remover VIP", panel()));
    expect(app.of("meta").map(([patch]) => (patch as { tags?: string[] }).tags)).toEqual([
      ["VIP"],
      ["VIP", "Lead"],
      ["Lead"],
    ]);

    const notes = panel().getByRole("textbox", { name: "Notas internas" });
    await type(notes, "Prefere falar à tarde");
    await click(button("Salvar notas", panel()));
    expect(app.of("meta").at(-1)).toEqual([{ notes: "Prefere falar à tarde" }]);

    const line = () => panel().getByRole("textbox", { name: "Adicionar item…" });
    await type(line(), "Mandar proposta");
    await press(line(), "Enter");
    await click(panel().getByRole("checkbox", { name: "Mandar proposta" }));
    expect(app.of("meta").at(-1)).toMatchObject([{ checklist: [{ text: "Mandar proposta", done: true }] }]);

    expect(panel().getByRole("img", { name: "a.jpg" })).toBeTruthy();
    await click(panel().getByRole("radio", { name: /^Docs/ }));
    expect(panel().getByText("contrato.pdf")).toBeTruthy();
    await click(panel().getByRole("radio", { name: /^Links/ }));
    expect(
      panel()
        .getByRole("link", { name: /exemplo\.com\/proposta$/ })
        .getAttribute("href"),
    ).toBe("https://exemplo.com/proposta");
  });

  test("a second tag added before the first is answered builds on it", async () => {
    const sent: string[][] = [];
    await go({
      dossier: true,
      over: {
        updateChatMeta: (_o: string, _a: string, _c: string, patch: { tags: string[] }) => {
          sent.push(patch.tags);
          return new Promise(() => {});
        },
      },
    });
    const tag = () => panel().getByRole("textbox", { name: "Adicionar etiqueta…" });
    await type(tag(), "VIP");
    await press(tag(), "Enter");
    await type(tag(), "Lead");
    await press(tag(), "Enter");
    expect(sent).toEqual([["VIP"], ["VIP", "Lead"]]);
  });

  test("clicking a dossier media tile opens the in-page lightbox, and broken video thumbs fall back cleanly", async () => {
    const img = message({
      kind: "image",
      file: true,
      media: { mimeType: "image/jpeg", fileName: "a.jpg", seconds: null },
    });
    const vid = message({
      kind: "video",
      file: true,
      thumb: true,
      media: { mimeType: "video/mp4", fileName: "demo.mp4", seconds: 5 },
    });
    await go({
      dossier: true,
      over: {
        chatMedia: async (_o: string, _a: string, _c: string, tab: string) => ({
          items: tab === "media" ? [img, vid] : [],
        }),
      },
    });
    const videoImg = panel().getByRole("img", { name: "demo.mp4" });
    await act(async () => void fireEvent.error(videoImg));
    expect(panel().queryByRole("img", { name: "demo.mp4" })).toBeNull();
    expect(panel().getByRole("button", { name: "demo.mp4" })).toBeTruthy();

    await click(panel().getByRole("button", { name: "a.jpg" }));
    const lightbox = dialog("Foto");
    expect(lightbox.getByRole("button", { name: "Baixar" })).toBeTruthy();
    expect(lightbox.getByRole("button", { name: "Próxima" })).toBeTruthy();
  });
});

describe("what the composer writes for a person", () => {
  test("a shortcut finds its reply with the contact's name, and Enter on it writes it instead of sending it", async () => {
    const app = await go();
    await type(composer(), "/pre");
    const found = within(screen().getByRole("region", { name: "Respostas rápidas" }));
    await click(found.getByText("/preco").closest("button") as HTMLElement);
    expect(composer().value).toBe("Oi, Cliente Exemplo! O plano custa R$ 100.");
    await type(composer(), "/preco");
    await press(composer(), "Enter");
    expect(composer().value).toBe("Oi, Cliente Exemplo! O plano custa R$ 100.");
    expect(app.of("send")).toEqual([]);
    await press(composer(), "Enter");
    expect(app.of("send")).toMatchObject([[{ text: "Oi, Cliente Exemplo! O plano custa R$ 100.", keepFailed: true }]]);
  });

  test("quick replies are made and deleted", async () => {
    const app = await go();
    await click(button("Respostas rápidas"));
    await click(button("Gerenciar respostas rápidas"));
    const manager = () => dialog("Gerenciar respostas rápidas");
    await type(manager().getByRole("textbox", { name: "Atalho" }), "/ola");
    await type(manager().getByRole("textbox", { name: "Mensagem" }), "Olá, {nome}!");
    await click(manager().getByRole("button", { name: "Nova resposta rápida" }));
    expect(app.of("createReply")).toEqual([
      [{ accountId: ACCOUNT_ID, shortcut: "ola", title: "ola", body: "Olá, {nome}!" }],
    ]);
    await click(manager().getAllByRole("button", { name: "Apagar" })[0] as HTMLElement);
    expect(app.of("deleteReply")).toEqual([[id(800)]]);
  });

  test("a suggestion and a follow-up fill the composer and send nothing", async () => {
    const app = await go();
    await click(button("Sugerir resposta"));
    expect(composer().value).toBe("Mando a proposta hoje.");
    await click(button("Follow-up"));
    expect(composer().value).toBe("Conseguiu ver a proposta?");
    expect(app.of("suggest")).toEqual([[{ kind: "reply" }], [{ kind: "followup" }]]);
    expect(app.of("send")).toEqual([]);
  });

  test("a file picked from the Drive is sent", async () => {
    const app = await go();
    await click(button("Drive"));
    const first = screen().getByRole("dialog", { name: "Enviar do Drive" }).querySelector(".wa-drive-list__item");
    await click(first as HTMLElement);
    expect(app.of("drive")).toHaveLength(1);
    expect(screen().queryByRole("dialog", { name: "Enviar do Drive" })).toBeNull();
  });

  test("a Pix charge goes for the amount meant, and never for one that reads two ways", async () => {
    const app = await go();
    await click(button("Pix"));
    const drawer = () => within(screen().getByRole("region", { name: "Pix" }));
    await type(drawer().getByRole("textbox", { name: "Valor (R$)" }), "1,234");
    await click(drawer().getByRole("button", { name: "Enviar Pix" }));
    expect(app.of("pix")).toEqual([]);
    await type(drawer().getByRole("textbox", { name: "Valor (R$)" }), "1.500");
    await type(drawer().getByRole("textbox", { name: "Descrição" }), "Sinal");
    await click(drawer().getByRole("button", { name: "Enviar Pix" }));
    expect(app.of("pix")).toEqual([[{ amount: 1500, description: "Sinal" }]]);
  });

  test("what is written goes as a voice message in the server's voice", async () => {
    const app = await go();
    await type(composer(), "Bom dia!");
    await click(button("Enviar como áudio IA"));
    expect(app.of("voice")).toEqual([[{ text: "Bom dia!", voice: null }]]);
    expect(composer().value).toBe("");
  });

  test("the rules the composer reads by", () => {
    for (const [typed, amount] of [
      ["", 0],
      ["100", 100],
      ["R$ 1.234,56", 1234.56],
      ["1.500", 1500],
      ["1234.5", 1234.5],
      ["1,234.56", 1234.56],
      ["0,5", 0.5],
      ["1,234", null],
      ["1.5000", null],
      ["-3", null],
      ["dez", null],
    ] as const) {
      expect([typed, parsePixAmount(typed)]).toEqual([typed, amount]);
    }
    expect(fillQuickReply("Olá, {nome}!", { name: "", client: null })).toBe("Olá!");
    // A name is outside text: nothing in it is read as a pattern.
    expect(fillQuickReply("Oi {nome}", { name: "$& $' Ana", client: null })).toBe("Oi $& $' Ana");
    const own = replyOf({ id: "own" });
    const shared = replyOf({ id: "shared", accountId: null });
    expect(quickReplyFor("/PRECO", [shared, own], ACCOUNT_ID)?.id).toBe("own");
    expect(quickReplyFor("/preco agora", [own], ACCOUNT_ID)).toBeNull();
    expect(quickReplyFor("/outro", [own], ACCOUNT_ID)).toBeNull();
  });
});

describe("what a bubble says", () => {
  const brCode = "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR6304ABCD";

  test("a charge as its card, once, with the code to copy", async () => {
    const copied = clipboard();
    const charge = message({
      fromMe: true,
      body: `*Pagamento via Pix*\n\nPix copia e cola:\n\n${brCode}`,
      pix: { brCode, amount: 100, description: "Sinal", txid: "***", key: "a@b.com" },
    });
    await go({ messages: [charge] });
    const card = within(bubble(charge.id));
    expect(card.getByRole("img", { name: "Cobrança Pix" })).toBeTruthy();
    expect(bubble(charge.id).textContent).toContain("Sinal");
    expect(bubble(charge.id).textContent).not.toContain("Pix copia e cola:");
    await click(card.getByRole("button", { name: /Copiar Pix/ }));
    expect(copied).toEqual([brCode]);
  });

  test("a text that didn't leave says why and goes again; a file is not offered again", async () => {
    const text = message({ fromMe: true, body: "olá", status: "failed", errorText: "Sem sessão" });
    const file = message({
      fromMe: true,
      kind: "document",
      body: "",
      media: { mimeType: "application/pdf", fileName: "a.pdf", seconds: null },
      status: "failed",
    });
    const app = await go({ messages: [text, file] });
    expect(within(bubble(text.id)).getByRole("alert").textContent).toContain("Sem sessão");
    expect(within(bubble(file.id)).getByRole("alert").textContent).toContain("Não enviada");
    expect(within(bubble(file.id)).queryByRole("button", { name: "Tentar novamente" })).toBeNull();
    await click(within(bubble(text.id)).getByRole("button", { name: "Tentar novamente" }));
    expect(app.of("retry")).toEqual([[text.id]]);
    expect(within(bubble(text.id)).queryByRole("alert")).toBeNull();
  });

  test("a recording's words fold away, and one without them is put into words when asked", async () => {
    const sound = { mimeType: "audio/mpeg", fileName: null, seconds: 3 };
    const heard = message({ kind: "audio", file: true, media: sound, body: "bom dia" });
    const unheard = message({ kind: "audio", file: true, media: sound, body: "" });
    const app = await go({ messages: [heard, unheard] });
    expect(bubble(heard.id).textContent).toContain("bom dia");
    await click(within(bubble(heard.id)).getByRole("button", { name: "Ocultar transcrição" }));
    expect(bubble(heard.id).textContent).not.toContain("bom dia");
    await click(within(bubble(heard.id)).getByRole("button", { name: "Ver transcrição" }));
    expect(bubble(heard.id).textContent).toContain("bom dia");
    await click(within(bubble(unheard.id)).getByRole("button", { name: "Transcrever" }));
    expect(app.of("transcribe")).toEqual([[unheard.id]]);
    expect(bubble(unheard.id).textContent).toContain("quero um orçamento");
  });
});

describe("a number's rules and settings", () => {
  test("automatic replies and the business hours are saved, and a message is tried on them", async () => {
    const app = await go({ open: false });
    await menu(button("Mais"), "Auto-resposta e simulador");
    const rules = () => dialog("Respostas automáticas");
    await click(rules().getByRole("radio", { name: "Simulador" }));
    expect(rules().queryByRole("button", { name: "Salvar" })).toBeNull();
    expect(rules().getAllByRole("button", { name: "Fechar" })).toHaveLength(2);
    await type(rules().getByRole("textbox", { name: "Mensagem do cliente" }), "quanto é?");
    await click(rules().getByRole("button", { name: "Testar resposta" }));
    expect(app.of("simulate")).toMatchObject([[{ text: "quanto é?", isNew: true }]]);
    expect(rules().getByRole("group", { name: "O que o número responderia" }).textContent).toContain(
      "Estamos fechados.",
    );
    await click(rules().getByRole("radio", { name: "Regras e horário" }));
    await click(rules().getByRole("switch", { name: "Respostas automáticas ligadas" }));
    await click(rules().getByRole("switch", { name: "Horário de atendimento" }));
    await click(rules().getByRole("button", { name: "Sábado" }));
    await click(rules().getByRole("button", { name: "Salvar" }));
    expect(app.of("update")).toMatchObject([
      [{ autoReply: { enabled: true, away: { enabled: true, days: [1, 2, 3, 4, 5, 6] } } }],
    ]);
    expect(screen().queryByRole("dialog")).toBeNull();

    await menu(button("Mais"), "Auto-resposta e simulador");
    await click(rules().getByRole("radio", { name: "Simulador" }));
    await click(rules().getAllByRole("button", { name: "Fechar" })[1] as HTMLElement);
    expect(screen().queryByRole("dialog")).toBeNull();
  });

  test("a number of Meta's own is connected with what its console gives, and told what to paste there", async () => {
    const copied = clipboard();
    const app = await go({ open: false });
    await menu(button("Mais"), "Conectar outro número");
    const connect = () => dialog("Conectar número");
    await click(connect().getByRole("radio", { name: "API Oficial Meta" }));
    await type(connect().getByRole("textbox", { name: "Nome" }), "Oficial");
    await type(connect().getByRole("textbox", { name: "Phone Number ID" }), "123456789");
    await type(screen().getByRole("dialog").querySelector('input[type="password"]') as HTMLElement, "EAAG-token");
    await click(connect().getByRole("button", { name: "Conectar" }));
    expect(app.of("connectMeta")).toEqual([
      [{ label: "Oficial", phoneNumberId: "123456789", accessToken: "EAAG-token" }],
    ]);
    const done = dialog("Termine no painel da Meta");
    await click(done.getByRole("button", { name: "Copiar: URL de callback" }));
    await click(done.getByRole("button", { name: "Copiar: Token de verificação" }));
    expect(copied).toEqual([`${window.location.origin}/api/webhooks/whatsapp-meta/segredo`, "token-de-verificacao"]);
  });

  test("a direction rewrites the instructions and is undone; the Pix key and the board are saved", async () => {
    const app = await go({ open: false, account: { agentId: ADA_ID, pixConfig: null } });
    await menu(button("Mais"), "Configurar número");
    const settings = () => dialog("Configurar número");
    const instructions = () => settings().getByRole("textbox", { name: "Como o agente se porta neste número" });
    await type(settings().getByRole("textbox", { name: "Diretriz por voz ou texto" }), "ofereça a proposta");
    await click(settings().getByRole("button", { name: "Aplicar diretriz" }));
    expect((instructions() as HTMLTextAreaElement).value).toBe("Seja breve e sempre ofereça a proposta.");
    expect(app.of("draft")).toMatchObject([[{ text: "ofereça a proposta", current: "Seja breve." }]]);
    await click(settings().getByRole("button", { name: "Desfazer" }));
    expect((instructions() as HTMLTextAreaElement).value).toBe("Seja breve.");

    await type(settings().getByRole("textbox", { name: "Chave Pix" }), "financeiro@loja.com");
    await type(settings().getByRole("textbox", { name: "Nome de quem recebe" }), "Loja");
    await type(settings().getByRole("textbox", { name: "Cidade" }), "Recife");
    await choose(settings().getByRole("combobox", { name: "Quadro Kanban padrão" }), "Vendas");
    await click(settings().getByRole("button", { name: "Salvar" }));
    expect(app.of("update")).toMatchObject([
      [
        {
          pixConfig: { key: "financeiro@loja.com", merchantName: "Loja", city: "Recife" },
          kanbanBoardId: app.board.id,
        },
      ],
    ]);
  });
});

describe("the sidebar, and a server that knows less", () => {
  test("WhatsApp counts what is unread and who waits for a person", async () => {
    const app = await go({ open: false, account: { unreadCount: 3, needsPersonCount: 2 } });
    await act(async () => void app.router.navigate({ to: "/org/$orgId/tools", params: { orgId: ORG_ID } }));
    await settle(8);
    expect(document.querySelector('[data-tool="whatsapp"] .tools-tile__count')?.textContent).toBe("5");
  });

  test("an older server and its number: the conversation reads and answers, with nothing it couldn't do", async () => {
    const old = accountOf();
    delete old.provider;
    delete old.agentMode;
    delete old.autoReply;
    delete old.pixConfig;
    delete old.kanbanBoardId;
    delete old.unreadCount;
    delete old.needsPersonCount;
    delete old.suggestionsCount;
    const failed = message({ fromMe: true, body: "olá", status: "failed" });
    const sent: unknown[] = [];
    await go({
      dossier: true,
      over: {
        overview: async () => ({ on: true, manage: true, accounts: [old] }),
        messages: async () => ({ chat: chatOf(), messages: [failed], next: null }),
        send: async (_o: string, _a: string, input: unknown) => {
          sent.push(input);
          return { chatId: CHAT_ID };
        },
        chatDetails: undefined,
        updateChatMeta: undefined,
        chatMedia: undefined,
        createKanbanCard: undefined,
        generateDossier: undefined,
        suggestReply: undefined,
        sendDriveFile: undefined,
        sendPix: undefined,
        sendVoiceText: undefined,
        retryMessage: undefined,
        transcribeMessage: undefined,
        quickReplies: undefined,
        simulate: undefined,
        connectMeta: undefined,
      },
    });
    expect(screen().queryByRole("toolbar", { name: "Ferramentas de mensagem" })).toBeNull();
    expect(within(bubble(failed.id)).queryByRole("button", { name: "Tentar novamente" })).toBeNull();
    expect(panel().queryByRole("textbox", { name: "Adicionar etiqueta…" })).toBeNull();
    await type(composer(), "/preco");
    await press(composer(), "Enter");
    expect(sent).toEqual([{ chatId: CHAT_ID, text: "/preco", replyToId: null }]);

    const more = button("Mais");
    more.focus();
    await press(more, "Enter");
    expect(screen().queryByRole("menuitem", { name: "Auto-resposta e simulador" })).toBeNull();
    await click(screen().getByRole("menuitem", { name: "Configurar número" }));
    expect(dialog("Configurar número").queryByRole("textbox", { name: "Chave Pix" })).toBeNull();
    await click(dialog("Configurar número").getByRole("button", { name: "Cancelar" }));
    await menu(button("Mais"), "Conectar outro número");
    expect(dialog("Conectar número").queryByRole("radio", { name: "API Oficial Meta" })).toBeNull();
  });

  test("the dossier stays folded on a phone even if desktop kept it open", async () => {
    const prevWidth = window.innerWidth;
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
      await go({ dossier: true });
      expect(screen().queryByRole("complementary", { name: "Prontuário" })).toBeNull();
      expect(localStorage.getItem("dougbot.wa.dossier")).toBe("1");

      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
      await go({ dossier: true });
      expect(screen().getByRole("complementary", { name: "Prontuário" })).toBeTruthy();
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
      await act(async () => void window.dispatchEvent(new Event("resize")));
      await settle(4);
      expect(screen().queryByRole("complementary", { name: "Prontuário" })).toBeNull();
      expect(localStorage.getItem("dougbot.wa.dossier")).toBe("1");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevWidth });
    }
  });
});

describe("suggest mode and inline SuggestionCard (#314)", () => {
  const inboundOld = message({ id: id(201), fromMe: false, body: "qual o preço?" });
  const inboundNew = message({ id: id(202), fromMe: false, body: "e tem desconto?" });
  const baseSuggestion = {
    id: id(777),
    agentId: ADA_ID,
    messages: ["O plano mensal custa R$ 100."],
    forMessageId: inboundOld.id,
    action: "reply" as const,
    note: "Cliente pediu valores",
    createdAt: "2026-12-06T12:00:00.000Z",
  };

  test("renders SuggestionCard with stale warning, regenerates, and sends in one click", async () => {
    const app = await go({
      account: { agentId: ADA_ID, agentOn: true, agentMode: "suggest", suggestionsCount: 1 },
      chat: { agent: "on", suggestion: baseSuggestion },
      messages: [inboundOld, inboundNew],
    });
    const card = within(screen().getByRole("region", { name: "Sugestão de resposta" }));
    expect(card.getByText(/Sugestão de Ada/)).toBeTruthy();
    expect(card.getByText("O plano mensal custa R$ 100.")).toBeTruthy();
    expect(card.getByText(/Cliente pediu valores/)).toBeTruthy();
    expect(card.getByText("Nova mensagem chegou")).toBeTruthy();

    // Regenerate calls suggestReply with save: true and replaces the suggestion.
    await click(card.getByRole("button", { name: "Regerar" }));
    expect(app.of("suggest")).toEqual([[{ kind: "reply", save: true }]]);
    expect(
      within(screen().getByRole("region", { name: "Sugestão de resposta" })).getByText("Mando a proposta hoje."),
    ).toBeTruthy();

    // One-click Send sends with suggestionId and removes the card.
    await click(
      within(screen().getByRole("region", { name: "Sugestão de resposta" })).getByRole("button", { name: "Enviar" }),
    );
    expect(app.of("sendSuggestion")).toEqual([[{ suggestionId: id(888), keepFailed: true }]]);
    expect(screen().queryByRole("region", { name: "Sugestão de resposta" })).toBeNull();
  });

  test("editing moves suggestion text into composer and dismissing discards it", async () => {
    const appEdit = await go({
      account: { agentId: ADA_ID, agentOn: true, agentMode: "suggest" },
      chat: { agent: "on", suggestion: baseSuggestion },
      messages: [inboundOld],
    });
    await click(
      within(screen().getByRole("region", { name: "Sugestão de resposta" })).getByRole("button", { name: "Editar" }),
    );
    expect(composer().value).toBe("O plano mensal custa R$ 100.");
    expect(appEdit.of("dismissSuggestion")).toHaveLength(1);
    expect(screen().queryByRole("region", { name: "Sugestão de resposta" })).toBeNull();

    cleanup();
    const appDismiss = await go({
      account: { agentId: ADA_ID, agentOn: true, agentMode: "suggest" },
      chat: { agent: "on", suggestion: baseSuggestion },
      messages: [inboundOld],
    });
    await click(
      within(screen().getByRole("region", { name: "Sugestão de resposta" })).getByRole("button", {
        name: "Descartar sugestão",
      }),
    );
    expect(appDismiss.of("dismissSuggestion")).toHaveLength(1);
    expect(appDismiss.of("sendSuggestion")).toEqual([]);
  });

  test("Sugestões filter and Sugestão row chip work in list, and NumberDialog switches to Só sugerir", async () => {
    const withSuggestion = chatOf({ id: id(21), name: "Clara", suggestion: baseSuggestion });
    const plain = chatOf({ id: id(22), name: "Diego", suggestion: null });
    const app = await go({
      open: false,
      chats: [withSuggestion, plain],
      account: { agentId: ADA_ID, agentOn: true, agentMode: "auto", suggestionsCount: 1 },
    });
    expect(rowOf("Clara").textContent).toContain("Sugestão");
    const filters = within(screen().getByRole("group", { name: "Filtrar conversas" }));
    expect(filters.getByRole("button", { name: /^Sugestões/ }).textContent).toBe("Sugestões1");
    await click(filters.getByRole("button", { name: /^Sugestões/ }));
    expect(names()).toEqual(["Clara"]);

    // Open NumberDialog and switch mode to Só sugerir.
    await menu(button("Mais"), "Configurar número");
    const settings = dialog("Configurar número");
    expect(settings.getByRole("combobox", { name: "Velocidade de digitação" })).toBeTruthy();
    await click(settings.getByRole("radio", { name: "Só sugerir" }));
    expect(settings.queryByRole("combobox", { name: "Velocidade de digitação" })).toBeNull();
    expect(settings.queryByRole("combobox", { name: "Pausa quando uma pessoa responde" })).toBeNull();
    await click(settings.getByRole("button", { name: "Salvar" }));
    expect(app.of("update")).toMatchObject([[{ agentOn: true, agentMode: "suggest" }]]);
  });
});
