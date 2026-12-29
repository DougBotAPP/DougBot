import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WhatsAppChat } from "@dougbot/client";
import { act, cleanup, render, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { useExtraWords } from "@/components/whatsapp/extra-words";
import { en as extraEn } from "@/components/whatsapp/extra-words.en";
import { ptBR as extraPtBR } from "@/components/whatsapp/extra-words.pt-BR";
import {
  chatTitle,
  preview,
  showPhone,
  sidebarPreviewEn,
  sidebarPreviewPtBR,
  sidebarPreviewWords,
  useSidebarPreviewWords,
} from "@/components/whatsapp/sidebar-preview";
import {
  useWords,
  chatTitle as wordsChatTitle,
  preview as wordsPreview,
  showPhone as wordsShowPhone,
} from "@/components/whatsapp/words";
import { en as wordsEn } from "@/components/whatsapp/words.en";
import { ptBR as wordsPtBR } from "@/components/whatsapp/words.pt-BR";
import { createI18n } from "@/i18n";
import { ADA_ID, createFakeApi, ORG_ID, seedDm, seedState } from "./fake-api";
import { renderApp, screen, settle, showIn } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const SRC = resolve(import.meta.dir, "../src");

const makeChat = (over: Partial<WhatsAppChat> = {}): WhatsAppChat => ({
  id: "0193e0a0-0000-7000-8000-00000000b001",
  phone: "5511999990000",
  name: "",
  group: false,
  ignored: false,
  lastAt: new Date().toISOString(),
  lastText: "",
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

function assertShapeParity(path: string, a: unknown, b: unknown) {
  expect(typeof a, path).toBe(typeof b);
  if (Array.isArray(a) && Array.isArray(b)) {
    expect(a.length, path).toBe(b.length);
    for (let i = 0; i < a.length; i++) assertShapeParity(`${path}[${i}]`, a[i], b[i]);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    expect(keysA, path).toEqual(keysB);
    for (const key of keysA) {
      assertShapeParity(`${path}.${key}`, (a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]);
    }
  }
}

describe("WhatsApp sidebar & locale dictionary split boundaries", () => {
  test("WhatsAppParts imports only the lightweight sidebar preview helper, never the full WhatsApp dictionaries", () => {
    const source = readFileSync(resolve(SRC, "components/lab/WhatsAppParts.tsx"), "utf8");
    expect(source).toContain("../whatsapp/sidebar-preview");
    expect(source).not.toMatch(/from\s+["'][^"']*whatsapp\/words["']/);
    expect(source).not.toMatch(/from\s+["'][^"']*whatsapp\/extra-words["']/);
    expect(source).not.toMatch(/from\s+["'][^"']*whatsapp\/locale-(?:store|pack)/);
  });

  test("sidebar-preview stays leaf-only with no imports of full dictionaries or ignore tables", () => {
    const source = readFileSync(resolve(SRC, "components/whatsapp/sidebar-preview.ts"), "utf8");
    expect(source).not.toMatch(/from\s+["']\.\/(?:words|extra-words|locale-)/);
    expect(source).not.toContain("whatsapp-ignore");
  });

  test("words.ts and extra-words.ts never eagerly static-import locale dictionaries", () => {
    for (const rel of ["components/whatsapp/words.ts", "components/whatsapp/extra-words.ts"]) {
      const source = readFileSync(resolve(SRC, rel), "utf8");
      const runtimeImports = [...source.matchAll(/^import\s+(?!type\b)[^;]+from\s+["']([^"']+)["']/gm)].map(
        (m) => m[1],
      );
      for (const spec of runtimeImports) {
        expect(spec).not.toMatch(/(?:words|extra-words|locale-pack)\.(?:en|pt-BR)$/);
      }
    }
  });
});

describe("WhatsApp words and helpers parity across pt-BR and en", () => {
  test("words.ts re-exports the exact same helper references as sidebar-preview.ts", () => {
    expect(wordsShowPhone).toBe(showPhone);
    expect(wordsChatTitle).toBe(chatTitle);
    expect(wordsPreview).toBe(preview);
  });

  test("sidebar preview dictionaries match the full WhatsApp dictionaries exactly", () => {
    expect(wordsEn.you).toBe(sidebarPreviewEn.you);
    expect(wordsEn.group).toBe(sidebarPreviewEn.group);
    expect(wordsEn.unknown).toBe(sidebarPreviewEn.unknown);
    expect(wordsEn.kind).toEqual(sidebarPreviewEn.kind);

    expect(wordsPtBR.you).toBe(sidebarPreviewPtBR.you);
    expect(wordsPtBR.group).toBe(sidebarPreviewPtBR.group);
    expect(wordsPtBR.unknown).toBe(sidebarPreviewPtBR.unknown);
    expect(wordsPtBR.kind).toEqual(sidebarPreviewPtBR.kind);
  });

  test("en and pt-BR dictionaries have identical deep shapes and working formatters", () => {
    assertShapeParity("words", wordsEn, wordsPtBR);
    assertShapeParity("extra-words", extraEn, extraPtBR);

    expect(wordsEn.sharing.number("Sales")).toBe("Doug number shared by Sales");
    expect(wordsEn.sharing.number(null)).toBe("Shared Doug number");
    expect(wordsPtBR.sharing.number("Comercial")).toBe("Número do Doug compartilhado de Comercial");
    expect(wordsPtBR.sharing.number(null)).toBe("Número do Doug compartilhado");

    expect(wordsEn.style.seconds(30)).toBe("30 seconds");
    expect(wordsEn.style.seconds(60)).toBe("1 minute");
    expect(wordsEn.style.seconds(120)).toBe("2 minutes");
    expect(wordsPtBR.style.seconds(30)).toBe("30 segundos");
    expect(wordsPtBR.style.seconds(60)).toBe("1 minuto");
    expect(wordsPtBR.style.seconds(120)).toBe("2 minutos");

    expect(wordsEn.style.minutes(30)).toBe("30 minutes");
    expect(wordsEn.style.minutes(60)).toBe("1 hour");
    expect(wordsEn.style.minutes(120)).toBe("2 hours");
    expect(wordsPtBR.style.minutes(30)).toBe("30 minutos");
    expect(wordsPtBR.style.minutes(60)).toBe("1 hora");
    expect(wordsPtBR.style.minutes(120)).toBe("2 horas");

    expect(extraEn.autoReply.keyword(2)).toBe("Keyword 2");
    expect(extraPtBR.autoReply.keyword(2)).toBe("Palavra-chave 2");
    expect(extraEn.direction.heard("hello")).toBe("Heard: “hello”");
    expect(extraPtBR.direction.heard("oi")).toBe("Ouvi: “oi”");
  });

  test("showPhone, chatTitle, and preview behave identically in pt-BR and en", () => {
    expect(showPhone(null)).toBe("");
    expect(showPhone("")).toBe("");
    expect(showPhone("5511999990000")).toBe("+55 11 99999-0000");
    expect(showPhone("551133334444")).toBe("+55 11 3333-4444");
    expect(showPhone("14155550199")).toBe("+14155550199");

    const named = makeChat({ name: "Marina" });
    const phoneOnly = makeChat({ name: "", phone: "5511988887777" });
    const unnamedGroup = makeChat({ name: "", phone: null, group: true });
    const unnamedDirect = makeChat({ name: "", phone: null, group: false });

    for (const [lang, full] of [
      ["pt-BR", wordsPtBR],
      ["en", wordsEn],
      ["es", wordsEn],
    ] as const) {
      const mini = sidebarPreviewWords(lang);
      for (const chat of [named, phoneOnly, unnamedGroup, unnamedDirect]) {
        expect(chatTitle(chat, mini)).toBe(chatTitle(chat, full));
      }
      expect(chatTitle(unnamedGroup, mini)).toBe(lang === "pt-BR" ? "Grupo" : "Group");
      expect(chatTitle(unnamedDirect, mini)).toBe(lang === "pt-BR" ? "Número desconhecido" : "Unknown number");

      for (const kind of [
        "image",
        "video",
        "audio",
        "document",
        "sticker",
        "location",
        "contact",
        "poll",
        "other",
        "deleted",
        "text",
        "unknown-kind",
      ]) {
        expect(preview(kind, "", mini)).toBe(preview(kind, "", full));
        expect(preview(kind, "Olá", mini)).toBe("Olá");
      }
      expect(preview("text", "", mini)).toBe("");
      expect(preview("unknown-kind", "", mini)).toBe(lang === "pt-BR" ? "Mensagem" : "Message");
    }
  });

  test("useWords, useExtraWords, and useSidebarPreviewWords render synchronously in pt-BR, en, and react to live language switches", async () => {
    function Probe() {
      const w = useWords();
      const extra = useExtraWords();
      const side = useSidebarPreviewWords();
      return (
        <div>
          <span data-testid="search">{w.search}</span>
          <span data-testid="auto-reply">{extra.autoReply.title}</span>
          <span data-testid="you">{side.you}</span>
          <span data-testid="audio">{side.kind.audio}</span>
        </div>
      );
    }

    const i18nPt = createI18n("pt-BR");
    const rendered = render(
      <I18nextProvider i18n={i18nPt}>
        <Probe />
      </I18nextProvider>,
    );
    expect(rendered.getByTestId("search").textContent).toBe("Buscar conversas");
    expect(rendered.getByTestId("auto-reply").textContent).toBe("Respostas automáticas");
    expect(rendered.getByTestId("you").textContent).toBe("Você");
    expect(rendered.getByTestId("audio").textContent).toBe("Mensagem de voz");

    await act(async () => {
      await i18nPt.changeLanguage("en");
    });
    expect(rendered.getByTestId("search").textContent).toBe("Search conversations");
    expect(rendered.getByTestId("auto-reply").textContent).toBe("Automatic replies");
    expect(rendered.getByTestId("you").textContent).toBe("You");
    expect(rendered.getByTestId("audio").textContent).toBe("Voice message");

    await act(async () => {
      await i18nPt.changeLanguage("es");
    });
    expect(rendered.getByTestId("search").textContent).toBe("Search conversations");
    expect(rendered.getByTestId("auto-reply").textContent).toBe("Automatic replies");
    expect(rendered.getByTestId("you").textContent).toBe("You");

    rendered.unmount();

    const i18nEn = createI18n("en");
    const enView = render(
      <I18nextProvider i18n={i18nEn}>
        <Probe />
      </I18nextProvider>,
    );
    expect(enView.getByTestId("search").textContent).toBe("Search conversations");
    expect(enView.getByTestId("auto-reply").textContent).toBe("Automatic replies");
    expect(enView.getByTestId("you").textContent).toBe("You");
    expect(enView.getByTestId("audio").textContent).toBe("Voice message");
  });

  test("WhatsAppParts renders identical sidebar conversation previews in both pt-BR and en", async () => {
    const ACCOUNT_ID = "0193e0a0-0000-7000-8000-00000000a099";
    const chats = [
      makeChat({
        id: "c-me",
        name: "Marina",
        lastText: "ok!",
        lastFromMe: true,
        lastAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      makeChat({
        id: "c-audio",
        name: "Caio",
        lastText: "",
        lastKind: "audio",
        lastAt: new Date(Date.now() - 120_000).toISOString(),
      }),
      makeChat({
        id: "c-group",
        name: "",
        phone: null,
        group: true,
        lastText: "",
        lastKind: "image",
        lastAt: new Date(Date.now() - 180_000).toISOString(),
      }),
      makeChat({
        id: "c-unknown",
        name: "",
        phone: null,
        group: false,
        lastText: "",
        lastKind: "document",
        lastAt: new Date(Date.now() - 240_000).toISOString(),
      }),
    ];

    const state = seedState();
    seedDm(state, { type: "agent", id: ADA_ID }, { unread: 0 });
    state.sidebarView = { agentSort: "recent", showAllAgents: false, pins: null, whatsapp: true } as never;
    const whatsapp = {
      overview: async () => ({
        on: true,
        manage: true,
        accounts: [
          {
            id: ACCOUNT_ID,
            label: "Comercial",
            status: "connected",
            mine: true,
            manage: true,
            unreadCount: 0,
            unreadChats: 0,
          },
        ],
      }),
      chats: async () => ({ chats, next: null }),
    };

    const { services } = await renderApp(`/org/${ORG_ID}/home`, {
      api: Object.assign(createFakeApi(state), { whatsapp }) as never,
    });
    await settle(12);

    const region = () => screen().getByRole("region", { name: "WhatsApp · Comercial" });
    const rowNames = () => [...region().querySelectorAll(".lab-side__row-name")].map((n) => n.textContent);
    const rowLines = () => [...region().querySelectorAll(".lab-side__row-line")].map((n) => n.textContent);

    expect(rowNames()).toEqual(["Marina", "Caio", "Grupo", "Número desconhecido"]);
    expect(rowLines()).toEqual(["Você: ok!", "Mensagem de voz", "Foto", "Documento"]);
    expect(within(region()).getByRole("link", { name: "Ver todas as conversas do WhatsApp" })).toBeTruthy();

    await showIn(services, "en");
    await settle(6);

    expect(rowNames()).toEqual(["Marina", "Caio", "Group", "Unknown number"]);
    expect(rowLines()).toEqual(["You: ok!", "Voice message", "Photo", "Document"]);
  });
});
