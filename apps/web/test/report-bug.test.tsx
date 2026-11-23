import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, ConversationSession, Message } from "@dougbot/client";
import { fakeMicrophone } from "@dougbot/ui/testing";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

let restore = () => {};
afterEach(() => {
  cleanup();
  restore();
  restore = () => {};
});

type VoiceInput = Parameters<ApiClient["voice"]["send"]>[2];

const click = (el: Element) => act(async () => fireEvent.click(el));

/** A server with a desk: the seeded workspace and its first agent take the reports. */
const withDesk = (voice = true) => {
  const state = seedState();
  const agent = state.agents[0];
  if (!agent) throw new Error("the seed has an agent");
  state.bugReportDesk = {
    agent: { id: agent.id, name: agent.name, handle: agent.handle },
    workspace: { id: ORG_ID, name: "Acme" },
    member: false,
    channelId: null,
    voice,
  };
  return { state, agent };
};

describe("/reportabug (docs/adr/doug-0064-report-a-bug.md)", () => {
  test("a server without a desk says so", async () => {
    await renderApp("/reportabug", { api: createFakeApi(seedState()) });
    await settle(6);
    expect(screen().getByText("Os relatos de bug ainda não estão abertos")).toBeTruthy();
  });

  test("the words and a picture go to the agent's DM, shown on the page itself", async () => {
    const { state, agent } = withDesk();
    const { router } = await renderApp("/reportabug", { api: createFakeApi(state) });
    await settle(6);
    expect(screen().getByRole("heading", { name: "Reportar um bug" })).toBeTruthy();
    expect(screen().getByText(`${agent.name} lê e já começa a corrigir. Você acompanha tudo aqui.`)).toBeTruthy();
    const send = () => screen().getByRole("button", { name: "Enviar e começar a corrigir" }) as HTMLButtonElement;
    expect(send().disabled).toBe(true);

    const box = screen().getByRole("textbox", { name: "Reportar um bug" });
    await act(async () => fireEvent.change(box, { target: { value: "O botão de enviar não faz nada no Safari" } }));
    const picture = new File([new Uint8Array([137, 80, 78, 71])], "tela.png", { type: "image/png" });
    await act(async () => fireEvent.paste(box, { clipboardData: { files: [picture] } }));
    expect(screen().getByText("tela.png")).toBeTruthy();

    await click(send());
    await settle(8);
    const calls = state.calls.map((c) => c.method);
    expect(calls).toContain("system.openBugReport");
    // The picture went up before the words, which carry it.
    const post = state.calls.find((c) => c.method.endsWith(".post") || c.method === "chat.post");
    expect(post?.args).toContainEqual(
      expect.objectContaining({ body: "O botão de enviar não faz nada no Safari", attachments: [expect.any(String)] }),
    );
    // The page stays: the box empties and the conversation shows the report, never the workspace behind it.
    expect(router.state.location.pathname).toBe("/reportabug");
    expect((screen().getByRole("textbox", { name: "Reportar um bug" }) as HTMLTextAreaElement).value).toBe("");
    const conversation = screen().getByRole("region", { name: `Sua conversa com ${agent.name}` });
    expect(conversation.textContent).toContain("O botão de enviar não faz nada no Safari");
  });

  test("a file dropped anywhere on the page joins the report, and no microphone without voice", async () => {
    const { state } = withDesk(false);
    await renderApp("/reportabug", { api: createFakeApi(state) });
    await settle(6);
    expect(screen().queryByRole("button", { name: "Gravar áudio" })).toBeNull();
    const video = new File([new Uint8Array(64)], "bug.webm", { type: "video/webm" });
    const dataTransfer = { types: ["Files"], files: [video] };
    await act(async () => fireEvent.dragOver(document.body, { dataTransfer }));
    expect(screen().getByText("Solte para pôr no relato")).toBeTruthy();
    await act(async () => fireEvent.drop(document.body, { dataTransfer }));
    await settle(2);
    expect(screen().queryByText("Solte para pôr no relato")).toBeNull();
    expect(screen().getByText("bug.webm")).toBeTruthy();
    // Something else than a picture or a video stays out.
    const doc = new File(["x"], "notas.txt", { type: "text/plain" });
    await act(async () => fireEvent.drop(document.body, { dataTransfer: { types: ["Files"], files: [doc] } }));
    expect(screen().queryByText("notas.txt")).toBeNull();
  });

  test("a voice message goes as in a chat: its Send sends the report, with the typed words and the files", async () => {
    restore = fakeMicrophone();
    const { state } = withDesk();
    const api = createFakeApi(state);
    const sent: VoiceInput[] = [];
    api.voice.send = async (_org, _channel, input) => {
      sent.push(input);
      return { clipId: "clip-1" };
    };
    const { router } = await renderApp("/reportabug", { api });
    await settle(6);
    const picture = new File([new Uint8Array([137, 80, 78, 71])], "tela.png", { type: "image/png" });
    await act(async () => fireEvent.drop(document.body, { dataTransfer: { types: ["Files"], files: [picture] } }));
    const box = screen().getByRole("textbox", { name: "Reportar um bug" });
    await act(async () => fireEvent.change(box, { target: { value: "no Safari" } }));
    await act(async () => {
      fireEvent.pointerDown(screen().getByRole("button", { name: "Gravar áudio" }), { button: 0 });
      fireEvent.pointerUp(window);
    });
    await act(() => Bun.sleep(800));
    await click(screen().getByRole("button", { name: "Enviar áudio" }));
    await settle(8);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe("no Safari");
    expect(sent[0]?.attachments).toHaveLength(1);
    expect(state.calls.some((c) => c.method === "chat.post")).toBe(false);
    expect(router.state.location.pathname).toBe("/reportabug");
  });
});

describe("/reportabug's sessions, as a coding session's (docs/adr/doug-0056-conversation-sessions.md)", () => {
  test("pull requests are read from the agent's links, once each", async () => {
    const { pullRequestsIn } = await import("@/pages/ReportBugPage");
    const said = (type: "agent" | "person", body: string) => ({ author: { type }, body }) as unknown as Message;
    expect(
      pullRequestsIn([
        said("person", "https://github.com/DougBotAPP/dougbot/pull/3"),
        said("agent", "Abri a PR https://github.com/DougBotAPP/dougbot/pull/21 com a correção."),
        said("agent", "A #21 (https://github.com/DougBotAPP/dougbot/pull/21) passou nos testes."),
      ]),
    ).toEqual([{ n: 21, url: "https://github.com/DougBotAPP/dougbot/pull/21" }]);
  });

  test("the sessions list beside the conversation, a new one, and an earlier one read and continued", async () => {
    const { state, agent } = withDesk();
    const channelId = state.channels[0]?.id;
    if (!channelId || !state.bugReportDesk) throw new Error("the seed has a channel");
    state.bugReportDesk.channelId = channelId;
    state.bugReportDesk.member = true;
    const api = createFakeApi(state);
    const message = (id: string, type: "agent" | "person", body: string) =>
      ({
        id,
        body,
        author: { type, id: type === "agent" ? agent.id : "u", name: "x" },
        threadId: null,
        createdAt: `2026-11-23T10:0${id.length}:00.000Z`,
        meta: null,
      }) as unknown as Message;
    const session = (id: string | null, current: boolean, title: string, messages: number): ConversationSession => ({
      id,
      startedAt: current ? "2026-11-23T12:00:00.000Z" : "2026-11-22T12:00:00.000Z",
      endedAt: current ? null : "2026-11-23T12:00:00.000Z",
      current,
      title,
      messages,
      spans: [],
      heldRunIds: [],
      continuesId: null,
    });
    const calls: string[] = [];
    api.sessions = {
      list: async () => ({
        sessions: [session("s2", true, "O menu some no celular", 2), session(null, false, "O login cai", 2)],
      }),
      messages: async (_o, _c, id) => ({
        messages:
          id === "first"
            ? [
                message("a", "person", "O login cai"),
                message("bb", "agent", "Corrigido em https://github.com/DougBotAPP/dougbot/pull/7"),
              ]
            : [message("c", "person", "O menu some no celular"), message("dd", "agent", "Estou olhando.")],
      }),
      start: async () => {
        calls.push("start");
        return { session: null };
      },
      reopen: async (_o, _c, id) => {
        calls.push(`reopen:${id}`);
        return { session: null };
      },
    };
    await renderApp("/reportabug", { api });
    await settle(8);
    const list = screen().getByRole("navigation", { name: "Sessões" });
    expect(list.textContent).toContain("O menu some no celular");
    expect(list.textContent).toContain("O login cai");
    const conversation = () => screen().getByRole("region", { name: `Sua conversa com ${agent.name}` });
    expect(conversation().textContent).toContain("Estou olhando.");
    expect(conversation().textContent).not.toContain("O login cai");

    await click(screen().getByRole("button", { name: "Nova sessão" }));
    await settle(4);
    expect(calls).toEqual(["start"]);

    // An earlier session reads as it was, with its pull request, and no composer until it is continued.
    await click(screen().getByRole("button", { name: /O login cai/ }));
    await settle(6);
    expect(conversation().textContent).toContain("Corrigido em");
    expect(screen().getByRole("link", { name: "PR #7" }).getAttribute("href")).toBe(
      "https://github.com/DougBotAPP/dougbot/pull/7",
    );
    expect(screen().queryByRole("textbox", { name: "Reportar um bug" })).toBeNull();
    await click(screen().getByRole("button", { name: "Continuar esta sessão" }));
    await settle(4);
    expect(calls).toEqual(["start", "reopen:first"]);
  });
});
