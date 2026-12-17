import { afterEach, expect, test } from "bun:test";
import { keys, type ServerUpdate, type ServerUpdateNotice } from "@dougbot/client";
import { COMPOSE_HOW_TO } from "@dougbot/client/lib/server-outdated";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { resetOutdatedHidden } from "@/components/ServerOutdated";
import { resetServerUpdateFlow } from "@/components/ServerUpdate";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

// A newer DougBot server is out (docs/adr/doug-0071-outdated-server-notice.md): a line on top of the work area for
// owners and admins (the server sends it only to them), one-click update when the updater is live (matching Android),
// or "Como atualizar" with the command when manual, hidden until the page loads.

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetServerUpdateFlow();
});

const OLD = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const notice: ServerUpdateNotice = {
  current: { version: null, commit: OLD },
  latest: { version: "2026.11.27.1", commit: NEW, date: "2026-11-27T12:00:00.000Z" },
  notes: ["Chat: respostas mais rápidas", "Celular: Editar abre uma tela do app"],
  howTo: {
    guideUrl: "https://dougbot.app/docs/install-on-a-server#upgrades",
    command: COMPOSE_HOW_TO.command,
  },
};

const liveUpdate = (over: Partial<ServerUpdate> = {}): ServerUpdate => ({
  current: OLD,
  latest: NEW,
  available: true,
  behind: 2,
  changes: ["Celular: Editar antes abre uma tela do app", "Rodapé com Uso e Atualizar"],
  updater: true,
  state: "idle",
  since: null,
  ...over,
});

const go = async (
  withNotice: boolean,
  shown = notice,
  options: { serverUpdate?: ServerUpdate; failPoll?: () => boolean; failRequest?: () => boolean } = {},
) => {
  const state = seedState(options.serverUpdate ? { serverUpdate: options.serverUpdate } : {});
  if (withNotice && state.me) state.me = { ...state.me, updateAvailable: shown };
  const api = createFakeApi(state);
  const origServerUpdate = api.system.serverUpdate;
  const origRequestServerUpdate = api.system.requestServerUpdate;
  api.system.serverUpdate = async () => {
    if (options.failPoll?.()) throw new Error("server restarting");
    return origServerUpdate();
  };
  api.system.requestServerUpdate = async () => {
    if (options.failRequest?.()) throw new Error("request failed");
    return origRequestServerUpdate();
  };
  const rendered = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
  return { state, ...rendered };
};
const banner = () => document.querySelector('section[aria-label="Versão nova do servidor"]');
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(3);
};

test("nothing while the server is the newest, or for whoever the server doesn't tell", async () => {
  await go(false);
  expect(banner()).toBeNull();
});

test("the line names the version; Como atualizar shows the command, what's new and the guide", async () => {
  await go(true);
  const line = banner() as HTMLElement;
  expect(line.textContent).toContain("Há uma versão nova do DougBot para este servidor: 2026.11.27.1.");
  expect(line.textContent).toContain("Atualize para receber as novidades.");
  await click(within(line).getByRole("button", { name: "Como atualizar" }));
  const dialog = screen().getByRole("dialog", { name: "Atualizar este servidor" });
  expect(dialog.textContent).toContain("De 1111111 para 2026.11.27.1");
  expect(dialog.textContent).toContain(COMPOSE_HOW_TO.command);
  expect([...dialog.querySelectorAll(".server-update__changes li")].map((li) => li.textContent)).toEqual(notice.notes);
  expect(within(dialog).getByRole("link", { name: "Guia completo" }).getAttribute("href")).toBe(notice.howTo.guideUrl);
});

test("a server held on a version says so over a command that takes the pin out", async () => {
  const command = `cd "$(docker ps -a -f label=com.docker.compose.service=dougbot --format '{{.Label "com.docker.compose.project.working_dir"}}' | head -1)" && sed -i.bak '/^DOUGBOT_IMAGE=/d' .env && docker compose pull && docker compose up -d`;
  await go(true, {
    ...notice,
    latest: { ...notice.latest, commit: "3".repeat(40) },
    howTo: { guideUrl: "", command, pinned: true },
  });
  await click(within(banner() as HTMLElement).getByRole("button", { name: "Como atualizar" }));
  const dialog = screen().getByRole("dialog", { name: "Atualizar este servidor" });
  expect(dialog.textContent).toContain("Este servidor está preso numa versão (DOUGBOT_IMAGE no .env).");
  expect(dialog.querySelector(".ac-dialog__desc code")?.textContent).toBe("DOUGBOT_IMAGE");
  expect(dialog.textContent).toContain(command);
});

test("hidden only while the page lasts, and nothing is stored that keeps it hidden", async () => {
  await go(true);
  await click(within(banner() as HTMLElement).getByRole("button", { name: "Esconder por agora" }));
  expect(banner()).toBeNull();
  const stored = [sessionStorage, localStorage].flatMap((s) =>
    Array.from({ length: s.length }, (_, i) => s.key(i) ?? ""),
  );
  expect(stored.filter((k) => /outdated/i.test(k))).toEqual([]);
  // A remount in the same page (another workspace) keeps it hidden; a new page load starts with the module fresh.
  cleanup();
  await go(true);
  expect(banner()).toBeNull();
  resetOutdatedHidden();
});

test("with a live updater: banner offers one-click Atualizar, asks confirmation, tracks progress and reconnects on done", async () => {
  resetOutdatedHidden();
  let pollDown = false;
  const { state, services, sockets } = await go(true, notice, {
    serverUpdate: liveUpdate(),
    failPoll: () => pollDown,
  });

  // Top banner offers one-click Atualizar instead of manual Como atualizar.
  const line = banner() as HTMLElement;
  expect(within(line).queryByRole("button", { name: "Como atualizar" })).toBeNull();
  const updateBtn = within(line).getByRole("button", { name: "Atualizar" });
  expect(state.calls.some((c) => c.method === "system.requestServerUpdate")).toBe(false);

  // Clicking Atualizar opens the confirmation dialog first; closing it does not trigger the update.
  await click(updateBtn);
  const confirmDialog = screen().getByRole("dialog", { name: "Atualizar o DougBot" });
  expect(confirmDialog.textContent).toContain("Da versão 1111111 para a 2026.11.27.1");
  expect(confirmDialog.textContent).toContain(
    "Antes de trocar, ele faz backup do banco e espera os agentes terminarem o passo em que estão.",
  );
  expect([...confirmDialog.querySelectorAll(".server-update__changes li")].map((li) => li.textContent)).toEqual(
    notice.notes,
  );
  expect(confirmDialog.querySelector(".machine-command")).toBeNull();
  await click(within(confirmDialog).getByRole("button", { name: "Cancelar" }));
  expect(state.calls.some((c) => c.method === "system.requestServerUpdate")).toBe(false);

  // Reopen and confirm "Atualizar agora".
  await click(within(banner() as HTMLElement).getByRole("button", { name: "Atualizar" }));
  const dialog = screen().getByRole("dialog", { name: "Atualizar o DougBot" });
  await click(within(dialog).getByRole("button", { name: "Atualizar agora" }));
  expect(state.calls.some((c) => c.method === "system.requestServerUpdate")).toBe(true);
  expect(dialog.textContent).toContain("Pedido. O servidor começa em até um minuto.");
  expect(within(dialog).getByRole("button", { name: "Atualizar agora" }).hasAttribute("disabled")).toBe(true);
  // Dismiss button is hidden while updating so progress stays visible.
  expect(within(banner() as HTMLElement).queryByRole("button", { name: "Esconder por agora" })).toBeNull();

  // Polling advances to "updating".
  state.serverUpdate = liveUpdate({ state: "updating", since: new Date().toISOString() });
  await act(async () => {
    await services.queryClient.refetchQueries({ queryKey: keys.serverUpdate });
  });
  await settle(3);
  expect(dialog.textContent).toContain("Atualizando. O DougBot volta em alguns minutos.");
  expect((banner() as HTMLElement).textContent).toContain("Atualizando. O DougBot volta em alguns minutos.");

  // Server container restarts: temporary poll error shows reconnecting (not failed) and WS drops into backoff.
  const firstSocket = sockets.last();
  await act(async () => {
    firstSocket?.open();
    firstSocket?.drop();
  });
  const socketsBeforeDone = sockets.sockets.length;

  pollDown = true;
  await act(async () => {
    await services.queryClient.refetchQueries({ queryKey: keys.serverUpdate });
  });
  await settle(3);
  expect(dialog.textContent).toContain("Reconectando ao DougBot.");
  expect(dialog.textContent).not.toContain("A atualização não subiu");

  // Server comes back up healthy on the new version: phase becomes done, WS reconnects and me/instance refresh.
  pollDown = false;
  if (state.me) state.me = { ...state.me, updateAvailable: undefined };
  state.serverUpdate = liveUpdate({
    current: NEW,
    latest: NEW,
    available: false,
    behind: 0,
    changes: [],
    state: "done",
    since: new Date().toISOString(),
  });
  await act(async () => {
    await services.queryClient.refetchQueries({ queryKey: keys.serverUpdate });
  });
  await settle(6);

  // Success feedback stays visible in both dialog and banner, with Reload button and immediate WS reconnect.
  expect(dialog.textContent).toContain("DougBot atualizado.");
  expect(within(dialog).getByRole("button", { name: "Recarregar" })).toBeTruthy();
  expect((banner() as HTMLElement).textContent).toContain("DougBot atualizado.");
  expect(within(banner() as HTMLElement).getByRole("button", { name: "Recarregar" })).toBeTruthy();
  expect(sockets.sockets.length).toBeGreaterThan(socketsBeforeDone);
});

test("with a live updater: rollback failure and request error show clear error feedback and allow retry", async () => {
  resetOutdatedHidden();
  let failReq = true;
  const { state, services } = await go(true, notice, {
    serverUpdate: liveUpdate(),
    failRequest: () => failReq,
  });

  await click(within(banner() as HTMLElement).getByRole("button", { name: "Atualizar" }));
  const dialog = screen().getByRole("dialog", { name: "Atualizar o DougBot" });
  await click(within(dialog).getByRole("button", { name: "Atualizar agora" }));
  expect(within(dialog).getByRole("alert")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Atualizar agora" }).hasAttribute("disabled")).toBe(false);

  // Retry succeeds, then updater rolls back with state "failed".
  failReq = false;
  await click(within(dialog).getByRole("button", { name: "Atualizar agora" }));
  expect(dialog.textContent).toContain("Pedido. O servidor começa em até um minuto.");

  state.serverUpdate = liveUpdate({ state: "failed", since: new Date().toISOString() });
  await act(async () => {
    await services.queryClient.refetchQueries({ queryKey: keys.serverUpdate });
  });
  await settle(3);
  expect(dialog.textContent).toContain("A atualização não subiu, e o servidor voltou para a versão anterior.");
  expect((banner() as HTMLElement).textContent).toContain(
    "A atualização não subiu, e o servidor voltou para a versão anterior.",
  );
  expect(within(banner() as HTMLElement).getByRole("button", { name: "Tentar de novo" })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Atualizar agora" }).hasAttribute("disabled")).toBe(false);
});

test("docker owner without updater keeps manual command and also shows one-time setup command", async () => {
  resetOutdatedHidden();
  await go(true, notice, { serverUpdate: liveUpdate({ updater: false }) });
  await click(within(banner() as HTMLElement).getByRole("button", { name: "Como atualizar" }));
  const dialog = screen().getByRole("dialog", { name: "Atualizar este servidor" });
  const commands = [...dialog.querySelectorAll(".machine-command code")].map((el) => el.textContent);
  expect(commands[0]).toBe(COMPOSE_HOW_TO.command);
  expect(commands[1]).toContain("/install/doug-update.sh");
});
