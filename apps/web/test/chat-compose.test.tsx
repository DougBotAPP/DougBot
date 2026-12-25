import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { localMeta, quoteExcerpt, replyOf } from "@dougbot/client/lib/reply";
import { installTitleTips, TITLE_TIP_ID, TITLE_TIP_OPEN_MS } from "@dougbot/ui";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { objectUrls } from "@/components/artifacts/FileView";
import { readDraftAttachments } from "@/hooks/useComposerDraft";
import * as printImage from "@/lib/print-image";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { openMoreMenu, renderApp, screen, settle, showIn } from "./render";

afterEach(() => {
  cleanup();
  try {
    localStorage.clear();
  } catch {}
});

const open = async (state = seedState()) => {
  const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(6);
  const socket = r.sockets.last();
  await act(async () => socket.open());
  await settle(2);
  return { ...r, socket, state };
};
const composer = () => screen().getByRole("combobox", { name: /Mensagem para/ }) as HTMLTextAreaElement;
const article = (text: string) =>
  screen()
    .getAllByRole("article")
    .find((a) => a.textContent?.includes(text)) as HTMLElement;
const pickEmoji = async (trigger: HTMLElement, name: string) => {
  await act(async () => fireEvent.click(trigger));
  await settle(1);
  const picker = screen().getByRole("dialog", { name: "Emojis" });
  await act(async () => fireEvent.click(within(picker).getByRole("button", { name })));
  await settle(3);
};

/** The buttons and the text box of a composer's one row, by name, in the order they are drawn. */
const rowOf = (box: HTMLElement) =>
  Array.from((box.closest(".ac-composer__row") as HTMLElement).querySelectorAll("button, textarea")).map((el) =>
    el.getAttribute("aria-label"),
  );

describe("composer row and formatting", () => {
  test("a channel, a thread and a DM: the plus (attach and emoji in it), the text and send, and no formatting bar at rest", async () => {
    await open();
    // The redesign (docs/adr/doug-0055-redesign-vidro.md): live voice at the bar's end, in Send's place while it is
    // empty; emoji in the "+" menu. Where the browser listens, a microphone dictates before Send (none in this test DOM).
    expect(rowOf(composer())).toEqual(["Anexar e mais", "Mensagem para #eng", "Enviar", "Começar chamada de voz"]);
    expect(screen().queryByRole("toolbar", { name: "Formatação" })).toBeNull();
    // Doug: a group's draft that calls an agent shows that agent's chip over the text (who will answer), gone with
    // the call.
    await act(async () => fireEvent.change(composer(), { target: { value: "@ada olha isso" } }));
    expect(composer().closest(".ac-composer")?.querySelector(".ac-composer__agent")?.textContent).toContain("Ada");
    await act(async () => fireEvent.change(composer(), { target: { value: "" } }));
    expect(composer().closest(".ac-composer")?.querySelector(".ac-composer__pills")).toBeNull();
    const bar = within(article("o login está devolvendo 401")).getByRole("toolbar");
    await act(async () => fireEvent.click(within(bar).getByRole("button", { name: "Responder" })));
    await settle(6);
    const reply = screen().getByRole("combobox", { name: "Responder na thread" });
    expect(rowOf(reply)).toEqual(["Anexar e mais", "Responder na thread", "Enviar"]);
    cleanup();
    await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api: createFakeApi(seedState()) });
    await settle(8);
    const dm = screen().getByRole("combobox", { name: "Mensagem para Ada" });
    expect(rowOf(dm)).toEqual(["Anexar e mais", "Mensagem para Ada", "Enviar", "Ligar para Ada"]);
    // No chip for the DM's agent: the header and the placeholder already say who.
    expect(dm.closest(".ac-composer")?.querySelector(".ac-composer__pills")).toBeNull();
    expect(screen().queryByRole("toolbar", { name: "Formatação" })).toBeNull();
  });

  test("Negrito wraps the selection in the channel composer; ⌘K makes a link, not the palette", async () => {
    await open();
    const box = composer();
    await act(async () => fireEvent.change(box, { target: { value: "olha o deploy" } }));
    box.focus();
    box.setSelectionRange(7, 13);
    await act(async () => fireEvent.select(box));
    const toolbar = screen().getByRole("toolbar", { name: "Formatação" });
    await act(async () => fireEvent.click(within(toolbar).getByRole("button", { name: "Negrito" })));
    expect(composer().value).toBe("olha o **deploy**");
    composer().setSelectionRange(0, 4);
    await act(async () => fireEvent.keyDown(composer(), { key: "k", metaKey: true }));
    await settle(1);
    expect(composer().value).toBe("[olha](https://) o **deploy**");
    expect(screen().queryByRole("dialog")).toBeNull();
    // Nothing selected (the box holds the cursor whenever a conversation is open): ⌘K is the palette.
    const linked = composer();
    linked.setSelectionRange(linked.value.length, linked.value.length);
    await act(async () => fireEvent.keyDown(linked, { key: "k", metaKey: true }));
    await settle(1);
    expect(linked.value).toBe("[olha](https://) o **deploy**");
    expect(screen().queryByRole("dialog")).not.toBeNull();
  });
});

describe("reactions on any message", () => {
  test("a person's message: Reagir picks an emoji, the pill shows who, a click takes it back", async () => {
    const { state } = await open();
    const msg = article("o login está devolvendo 401");
    const bar = within(msg).getByRole("toolbar", { name: "Ações da mensagem de João" });
    await pickEmoji(within(bar).getByRole("button", { name: "Reagir" }), "party popper");
    expect(state.calls.find((c) => c.method === "chat.react")?.args).toEqual([ORG_ID, "m-1", "🎉"]);
    const pills = within(article("o login está devolvendo 401")).getByRole("group", { name: "Reações" });
    const pill = within(pills).getByRole("button", { name: "você reagiu com 🎉" });
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    expect(pill.getAttribute("title")).toBe("você reagiu com 🎉");
    expect(pill.textContent).toContain("1");
    await act(async () => fireEvent.click(pill));
    await settle(3);
    expect(state.calls.find((c) => c.method === "chat.unreact")?.args).toEqual([ORG_ID, "m-1", "🎉"]);
    expect(within(article("o login está devolvendo 401")).queryByRole("group", { name: "Reações" })).toBeNull();
  });

  test("the pill shows before the server answers, and comes off when it refuses", async () => {
    const api = createFakeApi(seedState());
    let refuse: (error: Error) => void = () => {};
    api.chat.react = () => new Promise((_resolve, reject) => (refuse = reject));
    const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(6);
    await act(async () => r.sockets.last().open());
    await settle(2);
    const msg = article("o login está devolvendo 401");
    const bar = within(msg).getByRole("toolbar", { name: "Ações da mensagem de João" });
    await pickEmoji(within(bar).getByRole("button", { name: "Reagir" }), "party popper");
    const pills = () => within(article("o login está devolvendo 401")).queryByRole("group", { name: "Reações" });
    expect(within(pills() as HTMLElement).getByRole("button", { name: "você reagiu com 🎉" })).toBeTruthy();
    await act(async () => refuse(new Error("no")));
    await settle(2);
    expect(pills()).toBeNull();
  });

  test("👍 from the picker on an agent's reply is the +1 feedback; 👎 replaces it", async () => {
    const { state } = await open();
    const reply = article("Achei a causa");
    await act(async () => fireEvent.mouseEnter(reply));
    const bar = within(reply).getByRole("toolbar", { name: "Ações da mensagem de Ada" });
    await pickEmoji(within(bar).getByRole("button", { name: "Reagir" }), "thumbs up");
    expect(state.calls.find((c) => c.method === "chat.react")?.args).toEqual([ORG_ID, "m-2", "+1"]);
    const pills = within(article("Achei a causa")).getByRole("group", { name: "Reações" });
    expect(within(pills).getByRole("button", { name: "você reagiu com 👍" })).toBeTruthy();
    // The "Não ajudou" item in the "…" replaces it.
    const menu = await openMoreMenu(bar);
    await act(async () => fireEvent.click(within(menu).getByRole("menuitem", { name: "Não ajudou" })));
    await settle(4);
    expect(state.calls.find((c) => c.method === "chat.unreact")?.args).toEqual([ORG_ID, "m-2", "+1"]);
    expect(state.calls.filter((c) => c.method === "chat.react").at(-1)?.args[2]).toBe("-1");
  });

  test("live: someone else's reaction arrives over the socket with their name", async () => {
    const { socket } = await open();
    await act(async () =>
      socket.push({
        type: "event",
        channelId: ENG_ID,
        event: {
          type: "message.reactions",
          channelId: ENG_ID,
          messageId: "m-1",
          reactions: [{ reaction: "🚀", count: 1, userIds: ["u-joao"] }],
        },
      }),
    );
    await settle(2);
    const pills = within(article("o login está devolvendo 401")).getByRole("group", { name: "Reações" });
    const pill = within(pills).getByRole("button", { name: "João reagiu com 🚀" });
    expect(pill.getAttribute("aria-pressed")).toBe("false");
    // "+" adds another.
    expect(within(pills).getByRole("button", { name: "Adicionar reação" })).toBeTruthy();
  });

  test("the pill's hover text is the product's tip: every name whole, você first", async () => {
    const state = seedState();
    const joao = state.members.find((m) => m.userId === "u-joao");
    if (joao) joao.name = "João Pedro Lima";
    const { socket } = await open(state);
    const off = installTitleTips();
    try {
      await act(async () =>
        socket.push({
          type: "event",
          channelId: ENG_ID,
          event: {
            type: "message.reactions",
            channelId: ENG_ID,
            messageId: "m-1",
            reactions: [{ reaction: "🚀", count: 3, userIds: ["u-walter", "u-joao"], agentIds: [ADA_ID] }],
          },
        }),
      );
      await settle(2);
      // No line breaks inside a name: its spaces are no-break ones.
      const who = "você, João\u00a0Pedro\u00a0Lima e Ada reagiram com 🚀";
      const pills = within(article("o login está devolvendo 401")).getByRole("group", { name: "Reações" });
      const pill = within(pills).getByRole("button", { name: who });
      expect(pill.getAttribute("title")).toBe(who);
      await act(async () => fireEvent.pointerOver(pill, { pointerType: "mouse" }));
      // Held while the pointer is on it: the browser's own tooltip has nothing to show.
      expect(pill.getAttribute("title")).toBe("");
      await act(() => new Promise((r) => setTimeout(r, TITLE_TIP_OPEN_MS + 20)));
      expect(document.getElementById(TITLE_TIP_ID)?.textContent).toBe(who);
      expect(pill.getAttribute("aria-label")).toBe(who);
      expect(pill.hasAttribute("aria-describedby")).toBe(false);
      // "+" has no title: an icon-only control says its label.
      const add = within(pills).getByRole("button", { name: "Adicionar reação" });
      await act(async () => {
        fireEvent.pointerOut(pill, { pointerType: "mouse", relatedTarget: add });
        fireEvent.pointerOver(add, { pointerType: "mouse" });
      });
      expect(document.getElementById(TITLE_TIP_ID)?.textContent).toBe("Adicionar reação");
      expect(pill.getAttribute("title")).toBe(who);
      await act(async () => fireEvent.pointerOut(add, { pointerType: "mouse" }));
      expect(document.getElementById(TITLE_TIP_ID)).toBeNull();
    } finally {
      off();
    }
  });
});

// "Responder" opens the thread panel now (message-actions.test.tsx); a quote stays only for
// "Pedir correção" (agent-reactions.test.tsx) and the messages that already carry one.
describe("quotes", () => {
  test("quote helpers: one-line excerpt, meta read back safely", () => {
    expect(quoteExcerpt("a\n\nb   c")).toBe("a b c");
    expect(quoteExcerpt("x".repeat(300))).toHaveLength(200);
    expect(replyOf({ replyTo: { messageId: 1 } })).toBeNull();
    const meta = localMeta(
      {
        id: "m-9",
        channelId: ENG_ID,
        threadId: null,
        author: { type: "person", id: "u-joao" },
        body: "oi\ntudo bem?",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: "",
      },
      "João",
      [{ id: "f-1", version: 1, title: "a.txt" }],
    );
    expect(replyOf(meta)).toEqual({
      messageId: "m-9",
      threadId: null,
      author: { type: "person", id: "u-joao" },
      authorName: "João",
      excerpt: "oi tudo bem?",
    });
    expect(meta.artifacts).toEqual([{ id: "f-1", version: 1, title: "a.txt" }]);
  });
});

describe("attachments", () => {
  test("the order picked during upload survives a retry, the draft and the post", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    state.uploadFails = "plan.txt";
    let finish = () => {};
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const upload = api.artifacts.upload;
    api.artifacts.upload = async (...args) => {
      if (args[1].name === "slow.txt") await wait;
      return upload(...args);
    };
    const path = `/org/${ORG_ID}/c/${ENG_ID}`;
    const draft = () => readDraftAttachments("u-walter", `channel:${ENG_ID}`);
    const button = (name: string) => screen().getByRole("button", { name }) as HTMLButtonElement;
    await renderApp(path, { api });
    await settle(6);
    const input = document.querySelector('.channel__composer input[type="file"]') as HTMLInputElement;
    const files = ["slow.txt", "plan.txt", "notes.txt"].map((name) => new File([name], name, { type: "text/plain" }));
    await act(async () => fireEvent.change(input, { target: { files } }));
    await settle(4);
    expect(draft().map((f) => f.title)).toEqual(["notes.txt"]);
    await act(async () => fireEvent.click(button("Selecionar plan.txt, anexo 2 de 3")));
    await act(async () => fireEvent.click(button("Mover para a esquerda")));
    expect(button("Selecionar plan.txt, anexo 1 de 3").getAttribute("aria-pressed")).toBe("true");
    state.uploadFails = undefined;
    const strip = within(document.querySelector(".ac-composer__strip") as HTMLElement);
    await act(async () => fireEvent.click(strip.getByRole("button", { name: "Tentar de novo" })));
    await settle(3);
    expect(draft().map((f) => f.title)).toEqual(["plan.txt", "notes.txt"]);
    await act(async () => finish());
    await settle(3);
    const saved = draft();
    expect(saved.map((f) => f.title)).toEqual(["plan.txt", "slow.txt", "notes.txt"]);
    const slow = button("Selecionar slow.txt, anexo 2 de 3");
    await act(async () => {
      slow.focus();
      fireEvent.keyDown(slow, { key: "ArrowRight" });
    });
    expect(document.activeElement).toBe(slow);
    expect(button("Mover para a direita").disabled).toBe(true);
    const order = draft();
    expect(order.map((f) => f.title)).toEqual(["plan.txt", "notes.txt", "slow.txt"]);
    cleanup();
    const { services } = await renderApp(path, { api, reload: true });
    await settle(6);
    await showIn(services, "en");
    expect(button("Select slow.txt, attachment 3 of 3")).toBeTruthy();
    expect(button("Move left").disabled).toBe(true);
    await act(async () => fireEvent.click(button("Send")));
    await settle(4);
    expect(state.calls.find((c) => c.method === "chat.post")?.args[2]).toMatchObject({
      attachments: order.map((f) => f.id),
    });
    expect(state.calls.filter((c) => c.method === "artifacts.upload")).toHaveLength(4);
    expect(draft()).toEqual([]);
  });

  test("the approved copy replaces the screenshot before the first upload", async () => {
    const scan = spyOn(printImage, "scanPrint").mockResolvedValue({
      aspect: 1,
      masks: [{ kind: "name", left: 0, top: 0, right: 0.5, bottom: 0.1 }],
    });
    const copy = new File(["blurred"], "print.png", { type: "image/png" });
    const blur = spyOn(printImage, "blurPrint").mockResolvedValue(copy);
    try {
      const { state } = await open();
      const input = document.querySelector('.channel__composer input[type="file"]') as HTMLInputElement;
      const image = new File(["private"], "screenshot.png", { type: "image/png" });
      await act(async () => fireEvent.change(input, { target: { files: [image] } }));
      await settle(4);
      expect(state.calls.filter((call) => call.method === "artifacts.upload")).toHaveLength(0);
      await act(async () => fireEvent.click(screen().getByRole("button", { name: "Usar cópia desfocada" })));
      await settle(4);
      expect(state.calls.filter((call) => call.method === "artifacts.upload").map((call) => call.args[1])).toEqual([
        "print.png",
      ]);
      expect(screen().getByRole("button", { name: "Remover print.png" })).toBeTruthy();
    } finally {
      scan.mockRestore();
      blur.mockRestore();
    }
  });
  test("canceling a screenshot review never uploads the original", async () => {
    const { state } = await open();
    const input = document.querySelector('.channel__composer input[type="file"]') as HTMLInputElement;
    const image = new File(["private"], "screenshot.png", { type: "image/png" });
    await act(async () => fireEvent.change(input, { target: { files: [image] } }));
    await settle(4);
    const dialog = screen().getByRole("dialog", { name: "Revisar imagem" });
    expect(state.calls.filter((call) => call.method === "artifacts.upload")).toHaveLength(0);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" })));
    await settle(4);
    expect(state.calls.filter((call) => call.method === "artifacts.upload")).toHaveLength(0);
    expect(document.querySelector(".ac-composer__file")).toBeNull();
  });
  test("a picked file uploads to this channel, shows as a chip, and goes with the message", async () => {
    const { state } = await open();
    const input = document.querySelector('.channel__composer input[type="file"]') as HTMLInputElement;
    const file = new File(["oi"], "notas.txt", { type: "text/plain" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => fireEvent.change(input));
    await settle(4);
    expect(state.calls.find((c) => c.method === "artifacts.upload")?.args.slice(1)).toEqual([
      "notas.txt",
      { channelId: ENG_ID },
    ]);
    expect(screen().getByRole("button", { name: "Remover notas.txt" })).toBeTruthy();
    // Files alone can be sent.
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Enviar" })));
    await settle(4);
    const post = state.calls.find((c) => c.method === "chat.post")?.args[2] as { attachments?: string[] };
    expect(post.attachments).toHaveLength(1);
    expect(screen().queryByRole("button", { name: "Remover notas.txt" })).toBeNull();
  });

  test("files sit side by side: an image shows its thumbnail, others their size; the thumbnail is freed on remove", async () => {
    const realCreate = objectUrls.create;
    const realRevoke = objectUrls.revoke;
    const revoked: string[] = [];
    objectUrls.create = () => "blob:local-1";
    objectUrls.revoke = (url) => {
      revoked.push(url);
    };
    try {
      await open();
      const input = document.querySelector('.channel__composer input[type="file"]') as HTMLInputElement;
      const files = [
        new File([new Uint8Array([137, 80, 78, 71])], "foto.png", { type: "image/png" }),
        new File(["oi"], "notas.txt", { type: "text/plain" }),
      ];
      Object.defineProperty(input, "files", { configurable: true, value: files });
      await act(async () => fireEvent.change(input));
      await settle(4);
      await act(async () => fireEvent.click(screen().getByRole("button", { name: "Usar original" })));
      await settle(4);
      const tiles = document.querySelectorAll(".ac-composer__strip > .ac-composer__file");
      expect(tiles).toHaveLength(2);
      expect(tiles[0]?.querySelector("img")?.getAttribute("src")).toBe("blob:local-1");
      expect(tiles[1]?.querySelector("img")).toBeNull();
      expect(tiles[1]?.textContent).toMatch(/notas\.txt2\s?(byte|B)/);
      const thumbnail = screen().getByRole("button", { name: "Selecionar foto.png, anexo 1 de 2" });
      await act(async () => fireEvent.click(thumbnail));
      expect((screen().getByRole("button", { name: "Mover para a esquerda" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      await act(async () => fireEvent.click(screen().getByRole("button", { name: "Mover para a direita" })));
      expect(screen().getByRole("button", { name: "Selecionar foto.png, anexo 2 de 2", pressed: true })).toBe(
        thumbnail,
      );
      expect(document.querySelector(".ac-composer__strip")?.lastElementChild).toBe(tiles[0]);
      expect(revoked).toEqual([]);
      await act(async () => fireEvent.click(screen().getByRole("button", { name: "Remover foto.png" })));
      expect(revoked).toEqual(["blob:local-1"]);
      expect(screen().queryByRole("button", { name: "Mover para a direita" })).toBeNull();
    } finally {
      objectUrls.create = realCreate;
      objectUrls.revoke = realRevoke;
    }
  });
});
