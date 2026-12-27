import { afterEach, describe, expect, test } from "bun:test";
import { domWindow, setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { ApiError } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { forgetDevDrafts } from "../src/components/dev/draft";
import { type DevScene, devChanges, devFolderChanges, devLocal, devLoose, devPull, devScene } from "./dev-scene";
import { meWithRole, ORG_ID } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  forgetDevDrafts();
});

/** The page chooses its panes by its own width, which a test's DOM has none of. */
async function open(
  { pageWidth = 1100, ...over }: Partial<DevScene> & { pageWidth?: number } = {},
  /** The request on screen is "Campanha de frete" unless the address says otherwise ("" is the first screen). */
  asked?: string,
  before?: (made: Awaited<ReturnType<typeof devScene>>) => void,
) {
  const made = await devScene(over);
  const { missions } = await made.api.missions.list(ORG_ID, { status: "open" });
  const search = asked ?? `?m=${missions.find((m) => m.title === "Campanha de frete")?.id}`;
  before?.(made);
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => pageWidth });
  try {
    const view = await renderApp(`/org/${ORG_ID}/dev${search}`, { api: made.api });
    await settle(8);
    return { ...made, ...view };
  } finally {
    if (width) Object.defineProperty(HTMLElement.prototype, "clientWidth", width);
    else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  }
}

const press = async (el: Element) => {
  await act(async () => void fireEvent.click(el));
  await settle(4);
};
const panel = () => document.querySelector(".dev-pull") as HTMLElement;
const home = () => document.querySelector(".dev-home") as HTMLElement;
const box = () => within(home()).getByRole("textbox", { name: "O que você quer que façam?" }) as HTMLTextAreaElement;
const write = (value: string) => act(async () => void fireEvent.change(box(), { target: { value } }));
const send = () => press(within(home()).getByRole("button", { name: "Começar o pedido" }));
const pick = async (label: string, option: string) => {
  await press(within(home()).getByLabelText(label));
  await press(screen().getByRole("option", { name: option }));
};
const dialog = () => screen().getByRole("dialog");
const called = (scene: DevScene, name: string) => scene.calls.filter((c) => c.name === name).map((c) => c.input);

describe("DEV (ADR doug-0217)", () => {
  test("the list by project in plain words, what waits on me first, and the one open beside it", async () => {
    await open();
    const side = document.querySelector(".dev-side") as HTMLElement;
    expect(within(side).getByRole("heading", { name: "DEV" })).toBeTruthy();
    const words = side.textContent ?? "";
    for (const said of ["Juntar PR #81", "Espera você", "Check falhou", "loja", "api-de-pedidos"]) {
      expect(words).toContain(said);
    }
    expect(document.querySelector(".dev-head__title")?.textContent).toBe("Campanha de frete");
    expect(panel().textContent).toContain("PR #81");
    // The box writes to the agent, not to the channel its thread lives in.
    const box = document.querySelector(".dev-talk textarea, .dev-talk [contenteditable]") as HTMLElement;
    expect(box.getAttribute("placeholder") ?? box.getAttribute("data-placeholder")).toBe("Fale com o Junin");
  });

  test("a value on an added line changes with the keyboard, in the file it is in", async () => {
    const { scene } = await open();
    const value = screen().getAllByRole("slider")[0] as HTMLElement;
    expect(value.textContent).toBe("16000");
    await act(async () => void fireEvent.keyDown(value, { key: "ArrowUp" }));
    expect(called(scene, "edit")).toEqual([]);
    await act(async () => void fireEvent.keyDown(value, { key: "Enter" }));
    await settle(6);
    const [edit] = called(scene, "edit") as { file: string; line: number; from: string; to: string }[];
    expect(edit).toMatchObject({ file: "src/frete.ts", line: 10, from: "16000" });
    expect(Number(edit?.to)).toBeGreaterThan(16_000);
  });

  test("a change with no commit: commit and push; discarding asks first and names the files", async () => {
    const { scene } = await open({ changes: devLoose() });
    await press(within(panel()).getByRole("button", { name: "Descartar" }));
    expect(called(scene, "discard")).toEqual([]);
    expect(dialog().textContent).toContain("src/frete.ts");
    await press(within(dialog()).getByRole("button", { name: "Cancelar" }));
    await press(within(panel()).getByRole("button", { name: "Commit e push" }));
    expect(called(scene, "commit")).toEqual([{ push: true }]);
  });

  test("merging asks, then goes out on the very commit the person saw", async () => {
    const { scene } = await open();
    await press(within(panel()).getByRole("button", { name: "Juntar PR #81" }));
    expect(called(scene, "merge")).toEqual([]);
    expect(dialog().textContent).toContain("Juntar o PR #81 em main?");
    await press(within(dialog()).getByRole("button", { name: "Juntar PR #81" }));
    expect(called(scene, "merge")).toEqual([
      { number: 81, headSha: devPull().pull?.headSha as string, method: "squash" },
    ]);
  });

  test("a failed check: the next step is the agent fixing it, and nothing merges", async () => {
    const failed = devPull().checks.map((c, i) => (i ? c : { ...c, status: "failed" as const }));
    const { scene } = await open({ pull: devPull({ checks: failed }) });
    expect(within(panel()).queryByRole("button", { name: /^Juntar/ })).toBeNull();
    await press(within(panel()).getByRole("button", { name: "Pedir para Junin corrigir" }));
    expect(called(scene, "fix")).toEqual(["101"]);
  });

  test("no GitHub: says so with the way in, and the code stays readable", async () => {
    await open({
      pull: {
        ...devPull(),
        state: "no_github",
        miss: "not_connected",
        pull: null,
        checks: [],
        previews: [],
        remoteSha: null,
      },
    });
    expect(within(panel()).queryByRole("button", { name: /^Juntar/ })).toBeNull();
    expect(panel().textContent).toContain("GitHub");
    expect(document.querySelector('.dev-file[data-path="src/frete.ts"]')).toBeTruthy();
  });

  test("the list, the head and the button say one thing of a pull request, as GitHub has it now", async () => {
    await open({ pull: devPull({}, { merge: "conflict" }) });
    const row = document.querySelector(".dev-side__row[data-chosen]") as HTMLElement;
    expect(row.textContent).toContain("Tem conflito");
    expect(document.querySelector(".dev-head")?.textContent).toContain("Tem conflito");
    expect(within(panel()).getByRole("button", { name: "Pedir para Junin resolver" })).toBeTruthy();
    expect(document.querySelector(".dev-head")?.textContent).not.toContain("Pronto");
  });

  test("merging over a review that asked for changes says whose it is", async () => {
    await open();
    await press(within(panel()).getByRole("button", { name: "Juntar PR #81" }));
    expect(dialog().textContent).toContain("As mudanças que lia pediu ainda estão em aberto.");
  });

  test("when nothing can be read the failure is said once, with one way to try again", async () => {
    await open({}, undefined, ({ api }) => {
      const fail = async () => Promise.reject(new Error("down"));
      Object.assign(api.dev as object, { changes: fail, pull: fail });
    });
    expect(within(panel()).getAllByRole("button", { name: "Tentar de novo" })).toHaveLength(1);
  });

  test("with none in the address the page is a new request, open, beside the ones already made", async () => {
    await open({}, "");
    expect(within(home()).getByRole("heading", { level: 1, name: "O que vamos construir?" })).toBeTruthy();
    expect(within(home()).getByLabelText("Projeto").textContent).toContain("acme/loja");
    expect(document.querySelector(".dev-side")?.textContent).toContain("Campanha de frete");
    expect(document.querySelector(".dev-side [data-chosen]")).toBeNull();
    expect(
      within(document.querySelector(".dev-side") as HTMLElement)
        .getByRole("link", { name: "Novo pedido" })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  test("who may not ask for one lands on the first to look at, never on a form", async () => {
    await open({}, "", ({ state }) => {
      meWithRole(state, []);
      for (const role of state.roles ?? []) role.permissions = role.permissions.filter((p) => p !== "assign_work");
    });
    expect(home()).toBeNull();
    expect(document.querySelector(".dev-head__title")?.textContent).toBe("Campanha de frete");
  });

  test("the panes are tabs the arrows walk, each with the panel it opens", async () => {
    await open();
    const tabs = [...document.querySelectorAll<HTMLElement>(".dev-tabs [role=tab]")];
    expect(tabs.map((t) => t.tabIndex).sort()).toEqual([-1, -1, 0]);
    const on = tabs.find((t) => t.getAttribute("aria-selected") === "true") as HTMLElement;
    expect(document.getElementById(on.getAttribute("aria-controls") ?? "")?.getAttribute("role")).toBe("tabpanel");
  });

  test("at tablet width the conversation and the code share the tabs beside the pull request", async () => {
    const baseBranch = "release/ajustes-no-valor-minimo-para-frete-gratis-nas-compras-online";
    await open({ pageWidth: 800 }, undefined, ({ api }) => {
      const get = api.missions.get;
      api.missions.get = async (org, id) => ({ ...(await get(org, id)), baseBranch });
    });
    expect(screen().getByRole("tab", { name: "Conversa" }).getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".dev-talk .ac-msg__text .md")?.textContent).toContain("frete");
    await press(screen().getByRole("tab", { name: /Mudanças/ }));
    expect(document.querySelector(".dev-tabs__side")?.textContent).toContain(baseBranch);
    expect(document.querySelector(".dev-note")?.textContent).toContain("Pedir para Junin cuidar");
    expect(panel().textContent).toContain("PR #81");
  });

  test("on a phone the conversation, preview, code and pull request each get the full work area", async () => {
    const { happyDOM, innerWidth } = domWindow();
    happyDOM.setViewport({ width: 390 });
    try {
      await open({ pageWidth: 390 });
      const panes = within(screen().getByRole("radiogroup", { name: "O que mostrar" }));
      expect(document.querySelector(".dev-talk .ac-msg__text .md")?.textContent).toContain("frete");
      expect(document.querySelector(".dev-stage, .dev-pull, .dev-foot")).toBeNull();
      await press(panes.getByRole("radio", { name: "Resultado" }));
      expect(document.querySelector(".dev-result")?.textContent).toContain("Abrir Vercel");
      await press(panes.getByRole("radio", { name: "Código" }));
      expect(screen().getByRole("tab", { name: "Terminal" })).toBeTruthy();
      expect(document.querySelector(".dev-note")?.textContent).toContain("Pedir para Junin cuidar");
      await press(panes.getByRole("radio", { name: "PR" }));
      expect(panel().textContent).toContain("PR #81");
    } finally {
      happyDOM.setViewport({ width: innerWidth });
    }
  });

  test("a new request: its project and who leads come first, and the folder goes with who has it", async () => {
    const asked: unknown[] = [];
    const { router } = (await open({}, "", ({ api }) => {
      const create = api.missions.create;
      api.missions.create = async (org, input) => {
        asked.push(input);
        return create(org, input);
      };
    })) as unknown as { router: { state: { location: { search: { m?: string } } } } };
    expect(within(home()).getByLabelText("Quem lidera").textContent).toContain("Junin");
    await write("Filtro na busca");
    await send();
    expect(asked).toHaveLength(1);
    const {
      goal: said,
      folder,
      repo,
      team,
    } = asked[0] as {
      goal: string;
      folder?: string;
      repo?: string;
      team?: unknown;
    };
    // Where the agent's own folder isn't known, the repository comes to it first.
    expect(folder ? folder === "projetos/loja" : repo === "acme/loja").toBe(true);
    expect(said).toBe("Filtro na busca");
    expect(team).toBeUndefined();
    // It opens where it is followed.
    expect(router.state.location.search.m).toBeTruthy();
  });

  test("a folder of the computer: picked in the list, says what the copy leaves out, and goes in full", async () => {
    const asked: { folder?: string; repo?: string }[] = [];
    await open({ local: devLocal() }, "", ({ api }) => {
      const create = api.missions.create;
      api.missions.create = async (org, input) => {
        asked.push(input);
        return create(org, input);
      };
    });
    await write("Arruma o login");
    await pick("Projeto", "clientes / site");
    expect(home().textContent).toContain("3 arquivos sem commit ficam de fora");
    await send();
    expect(asked[0]).toMatchObject({ folder: "/Users/ana/projetos/clientes/site" });
    expect(asked[0]?.repo).toBeUndefined();
  });

  test("no folder allowed yet: says where it is allowed, and nothing goes out without one", async () => {
    const asked: unknown[] = [];
    await open({ local: devLocal({ folders: [], projects: [] }) }, "", ({ api }) => {
      const create = api.missions.create;
      api.missions.create = async (org, input) => {
        asked.push(input);
        return create(org, input);
      };
    });
    await write("Arruma o login");
    await pick("Projeto", "Uma pasta do computador…");
    expect(home().textContent).toContain("Preferências\u00a0›\u00a0Pastas");
    expect(home().textContent).toContain("Escolha uma pasta, ou outro projeto, para começar.");
    await send();
    expect(asked).toHaveLength(0);
    // Someone else's computer: its folders aren't offered at all.
    cleanup();
    forgetDevDrafts();
    sessionStorage.clear();
    await open({}, "");
    await press(within(home()).getByLabelText("Projeto"));
    expect(screen().queryByRole("option", { name: /pasta do computador/ })).toBeNull();
  });

  test("the work goes into the person's folder by one button, and what is in the way stays said", async () => {
    const none = { ...devPull(), state: "no_repo" as const, pull: null, checks: [], previews: [], remoteSha: null };
    const at = { repoDir: "/Users/ana/projetos/blog", local: devLocal(), pull: none, changes: devFolderChanges() };
    const { scene } = await open({ ...at, land: { state: "conflict", branch: "main", files: ["src/frete.ts"] } });
    const land = () => within(panel()).queryByRole("button", { name: "Trazer para a minha pasta" });
    expect(panel().textContent).toContain("Entra em main");
    expect(within(panel()).queryByRole("button", { name: /commit/ })).toBeNull();
    await press(land() as HTMLElement);
    expect(called(scene, "land")).toHaveLength(1);
    expect(within(panel()).getByRole("alert").textContent).toContain("src/frete.ts");
    expect(within(panel()).getByRole("button", { name: "Pedir para Junin resolver" })).toBeTruthy();

    scene.land = { state: "landed", branch: "main", files: [] };
    await press(land() as HTMLElement);
    expect(panel().textContent).toContain("Já está na sua pasta, em main.");
    expect(land()).toBeNull();

    // Someone who didn't connect the computer reads, with no button that would be refused.
    cleanup();
    await open({ ...at, changes: devFolderChanges(), local: { ...devLocal(), state: "not_yours" } });
    expect(land()).toBeNull();
  });

  test("who programs is any AI the lead has: the plans, the keys, the models and the effort, and it goes with the request", async () => {
    const asked: { ai?: unknown; executor?: unknown }[] = [];
    const { state } = await open({}, "", ({ api, state }) => {
      const key = (provider: string) => ({
        id: `key-${provider}`,
        provider,
        label: provider,
        keyHint: "7f2a",
        createdAt: "2026-12-01T00:00:00Z",
        revokedAt: null,
      });
      state.credentials = [key("deepseek"), key("gemini")] as typeof state.credentials;
      state.extraModels = [
        {
          id: "deepseek-v4-flash",
          label: "DeepSeek V4 Flash",
          provider: "deepseek",
          inputUsdPerMTok: 1,
          outputUsdPerMTok: 2,
        },
        { id: "gemini-4-pro", label: "Gemini 4 Pro", provider: "gemini", inputUsdPerMTok: 1, outputUsdPerMTok: 2 },
      ];
      const create = api.missions.create;
      api.missions.create = async (org, input) => {
        asked.push(input);
        return create(org, input);
      };
    });
    const field = () => within(home()).getByRole("button", { name: /^Quem programa/ });
    // With nothing picked it says who will: Claude Code, which the computer has.
    expect(field().textContent).toContain("Claude Code");
    await press(field());
    const card = () => document.querySelector(".mpl") as HTMLElement;
    const named = within(card())
      .getAllByRole("tab")
      .map((b) => b.getAttribute("title"));
    for (const ai of [/^Claude/, /^ChatGPT/, /^DeepSeek/, /^Gemini/]) {
      expect(named).toContainEqual(expect.stringMatching(ai));
    }
    // Another AI is connected from here, and a computer's AI has its effort under the model.
    expect(within(card()).getByRole("button", { name: "Conectar uma IA" })).toBeTruthy();
    await press(within(card()).getByRole("tab", { name: "Claude" }));
    await press(within(card()).getByRole("option", { name: /Opus/ }));
    expect(within(card()).getByRole("slider", { name: "Esforço" })).toBeTruthy();
    expect(field().textContent).toContain("Opus 5.5");
    await press(within(card()).getByRole("tab", { name: /^DeepSeek/ }));
    await press(within(card()).getByRole("option", { name: /V4 Flash/ }));
    expect(field().textContent).toContain("DeepSeek");
    await write("Filtro na busca");
    await send();
    expect(asked[0]).toMatchObject({ ai: { model: "deepseek-v4-flash", brain: { brain: "model" } } });
    expect(asked[0]?.executor).toBeUndefined();
    // The request's alone: the lead's own AI wasn't touched.
    expect(state.calls.some((c) => c.method === "agents.setBrain")).toBe(false);
  });

  test("the first request brings a repository of GitHub's, and gives the agent GitHub in the same place", async () => {
    const asked: { repo?: string; giveAccess?: boolean }[] = [];
    await open({}, "", ({ api, state }) => {
      api.missions.list = async () => ({ missions: [], counts: { active: 0, waitingYou: 0, closed: 0 } });
      state.githubRepos = {
        connected: true,
        truncated: false,
        accounts: [
          {
            login: "acme",
            installationId: 1,
            repositories: [{ fullName: "acme/vitrine", private: true, updatedAt: "2026-12-01T00:00:00Z" }],
          },
        ],
      } as unknown as typeof state.githubRepos;
      const create = api.missions.create;
      api.missions.create = async (org, input) => {
        asked.push(input);
        if (!input.giveAccess) throw new ApiError(409, "dev.github_no_access", "No access");
        return create(org, input);
      };
    });
    await press(within(home()).getByLabelText("Projeto"));
    await press(screen().getByRole("option", { name: /acme\/vitrine/ }));
    await write("Filtro na busca");
    await send();
    expect(asked).toMatchObject([{ repo: "acme/vitrine" }]);
    expect(asked[0]?.giveAccess).toBeUndefined();
    expect(within(home()).getByRole("alert").textContent).toContain("ainda não tem acesso ao GitHub");
    // What was written is still there, and goes with the press that gives the access.
    expect(box().value).toBe("Filtro na busca");
    await press(within(home()).getByRole("button", { name: "Liberar e começar" }));
    expect(asked[1]).toMatchObject({ repo: "acme/vitrine", giveAccess: true });
  });

  test("a team: one tap brings an agent in with its job, and what each delivers goes with the request", async () => {
    const asked: { agentId: string; team?: { agentId: string; job: string; delivers: string; note?: string }[] }[] = [];
    await open({}, "", ({ api }) => {
      const create = api.missions.create;
      api.missions.create = async (org, input) => {
        asked.push(input);
        return create(org, input);
      };
    });
    await press(within(home()).getByRole("button", { name: "Testar" }));
    await press(within(home()).getByRole("button", { name: "Outro agente" }));
    const mates = [...home().querySelectorAll<HTMLElement>(".dev-mate")];
    expect(mates).toHaveLength(2);
    // Each job is offered once, and nobody is in the team twice.
    expect(within(home()).queryByRole("button", { name: "Testar" })).toBeNull();
    await press(within(mates[0] as HTMLElement).getByRole("button", { name: /^Instruções para/ }));
    const note = within(mates[0] as HTMLElement).getByRole("textbox", { name: /^Instruções para/ });
    await act(async () => void fireEvent.change(note, { target: { value: "Teste no celular" } }));
    await write("Filtro na busca");
    await send();
    const [sent] = asked;
    expect(sent?.team).toMatchObject([
      { job: "test", delivers: "advice", note: "Teste no celular" },
      { job: "build", delivers: "code" },
    ]);
    const ids = [sent?.agentId, ...(sent?.team ?? []).map((m) => m.agentId)];
    expect(new Set(ids).size).toBe(3);
  });

  test("a print dropped anywhere on the page goes up with the request, once even when it is tried again", async () => {
    const asked: { attachments?: string[] }[] = [];
    const sent: string[] = [];
    await open({}, "", ({ api }) => {
      const upload = api.artifacts.upload;
      api.artifacts.upload = async (org, file, options) => {
        sent.push(file.name);
        return upload(org, file, options);
      };
      const create = api.missions.create;
      api.missions.create = async (org, input) => {
        asked.push(input);
        if (asked.length === 1) throw new ApiError(503, "unavailable", "Try again");
        return create(org, input);
      };
    });
    const print = new File(["x"], "busca.png", { type: "image/png" });
    const drop = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
      dataTransfer: { types: ["Files"], files: [print] },
    });
    await act(async () => void window.dispatchEvent(drop));
    expect(home().textContent).toContain("busca.png");
    await write("Filtro onde o print mostra");
    await send();
    expect(within(home()).getByRole("alert")).toBeTruthy();
    await send();
    expect(sent).toEqual(["busca.png"]);
    expect(asked[1]?.attachments).toHaveLength(1);
    expect(asked[1]?.attachments).toEqual(asked[0]?.attachments);
  });

  test("a request being written stays while another one is looked at", async () => {
    await open({}, "");
    await write("Filtro na busca");
    await press(
      within(document.querySelector(".dev-side") as HTMLElement).getAllByRole("link", {
        name: /Campanha/,
      })[0] as Element,
    );
    expect(home()).toBeNull();
    await press(within(document.querySelector(".dev-side") as HTMLElement).getByRole("link", { name: "Novo pedido" }));
    expect(box().value).toBe("Filtro na busca");
  });

  test("GitHub, Vercel and Cloudflare say where they stand, and each is connected right here", async () => {
    await open({}, "", ({ api }) => {
      const catalog = api.connectors.catalog;
      api.connectors.catalog = async () => {
        const all = await catalog();
        const { connectors } = all;
        const [first] = connectors;
        if (!first) throw new Error("no catalog");
        const vercel = { ...first, id: "vercel", label: "Vercel", auth: ["api_key" as const] };
        return { ...all, connectors: [...connectors.filter((c) => c.id !== "vercel"), vercel] };
      };
    });
    const links = [...home().querySelectorAll<HTMLElement>(".dev-link")];
    expect(links.map((l) => l.querySelector("b")?.textContent)).toEqual(expect.arrayContaining(["GitHub", "Vercel"]));
    await press(within(home()).getByRole("button", { name: "Conectar Vercel" }));
    expect(dialog().textContent).toContain("Vercel");
  });

  test("the list folded is a rail of faces, each saying its request and where it stands", async () => {
    await open();
    await press(
      within(document.querySelector(".dev-side") as HTMLElement).getByRole("button", {
        name: "Minimizar barra lateral",
      }),
    );
    const rail = document.querySelector(".lab-side--rail.dev-side") as HTMLElement;
    expect(within(rail).getByRole("link", { name: /Campanha de frete: Pronto/ })).toBeTruthy();
    expect(within(rail).getByRole("link", { name: "Novo pedido" })).toBeTruthy();
  });

  test("the computer is off: said by its name, with no buttons that would fail", async () => {
    await open({ changes: devChanges({ state: "offline", changes: null }) });
    expect(document.querySelector(".dev-work")?.textContent).toContain("Mac mini está desligado");
    expect(within(panel()).queryByRole("button", { name: /Commit/ })).toBeNull();
  });

  test("nothing yet: the request is already open", async () => {
    await open({}, "", ({ api }) => {
      api.missions.list = async () => ({ missions: [], counts: { active: 0, waitingYou: 0, closed: 0 } });
    });
    expect(box()).toBeTruthy();
    expect(document.querySelector(".dev-pull")).toBeNull();
  });

  test("a GitHub issue becomes the request's goal, with its address", async () => {
    const { scene } = await open({}, "");
    await press(within(home()).getByRole("button", { name: "Trazer uma issue" }));
    expect(called(scene, "issues")[0]).toMatchObject({ repo: "acme/loja" });
    await press(within(dialog()).getByText("Cupom aceita letra minúscula"));
    expect(box().value).toContain("Cupom aceita letra minúscula");
    expect(box().value).toContain("https://github.com/acme/loja/issues/88");
  });

  test("the team a request brought in stands in its head, with what each one delivers", async () => {
    await open({}, undefined, ({ api, state }) => {
      const mate = state.agents.find((a) => a.name !== "Junin");
      const get = api.missions.get;
      api.missions.get = async (org, id) => ({
        ...(await get(org, id)),
        team: [{ agentId: mate?.id ?? "", job: "review" as const, delivers: "advice" as const }],
      });
    });
    const team = document.querySelector(".dev-head__team") as HTMLElement;
    expect(team.getAttribute("aria-label")).toContain("Revisa o código (Parecer)");
  });

  test("Orca & T3 tab opens passively on click and starts a T3 Code thread via MCP", async () => {
    const { scene } = await open();
    const tab = within(document.querySelector(".dev-tabs") as HTMLElement).getByRole("tab", { name: /Orca & T3/ });
    await press(tab);
    const prompt = await within(document.querySelector(".dev-bridge") as HTMLElement).findByLabelText(
      "Rodar com T3 Code via MCP",
    );
    fireEvent.change(prompt, { target: { value: "Corrigir cálculo do frete" } });
    await press(
      within(document.querySelector(".dev-bridge") as HTMLElement).getByRole("button", {
        name: "Iniciar thread no T3",
      }),
    );
    expect(called(scene, "startT3")[0]).toMatchObject({ prompt: "Corrigir cálculo do frete" });
  });

  test("DevHome shows passive Orca & T3 status and offers reproducing a bug first", async () => {
    await open({}, "");
    const strip = within(home()).getByRole("button", { name: /Orca e T3 Code/ });
    expect(strip.getAttribute("aria-expanded")).toBe("false");
    expect(strip.textContent).toContain("0.0.81");
    await press(strip);
    expect(strip.getAttribute("aria-expanded")).toBe("true");
    await press(within(home()).getByRole("button", { name: "Reproduzir antes" }));
    expect(within(home()).getByText("Reproduz o erro antes")).toBeTruthy();
  });

  test("Orca & T3 drawers are mutually exclusive, preserve drafts across tabs, and hand off from Orca to T3", async () => {
    const { scene } = await open({}, undefined, ({ api }) => {
      const orcaSession = {
        id: "orca-wrk-1",
        tool: "orca" as const,
        kind: "worker" as const,
        title: "Reproduzir erro no carrinho",
        state: "working" as const,
        agent: "Claude Code",
        model: "claude-sonnet-4-5",
        summary: "Teste falhando criado em frete.test.ts",
        canSend: true,
        canStop: true,
      };
      if (api.dev) {
        api.dev.bridge = async () => ({
          state: "ready",
          why: null,
          orca: { state: "ready", running: true, version: "0.0.81" },
          t3: { state: "ready", running: true, version: "0.1.16", syncedCount: 1 },
          worktree: { linked: true, branch: "doug/frete-gratis", canActivate: true },
          project: { linked: true, name: "loja" },
          sessions: [orcaSession],
          orcaAgents: ["claude", "codex"],
          canAct: true,
          canDriveOrca: true,
          activeWriter: orcaSession,
        });
      }
    });

    const tabs = document.querySelector(".dev-tabs") as HTMLElement;
    await press(within(tabs).getByRole("tab", { name: /Orca & T3/ }));
    const panelEl = document.querySelector(".dev-bridge") as HTMLElement;

    // With an active session, both launchers start collapsed and the active session auto-expands.
    const t3Head = within(panelEl).getByRole("button", { name: /T3 Code \(MCP\)/ });
    const orcaHead = within(panelEl).getByRole("button", { name: /Orca.*Novo agente/ });
    expect(t3Head.getAttribute("aria-expanded")).toBe("false");
    expect(orcaHead.getAttribute("aria-expanded")).toBe("false");
    expect(within(panelEl).getByText("Teste falhando criado em frete.test.ts")).toBeTruthy();

    // Handoff from Orca expands T3, attaches the removable badge, and prefills a next-step instruction.
    await press(within(panelEl).getByRole("button", { name: "Enviar ao T3" }));
    expect(t3Head.getAttribute("aria-expanded")).toBe("true");
    expect(within(panelEl).getByText("Vindo do Orca: Reproduzir erro no carrinho")).toBeTruthy();
    const prompt = within(panelEl).getByLabelText("Rodar com T3 Code via MCP") as HTMLTextAreaElement;
    expect(prompt.value).toBe("Continue a partir desta sessão e valide o resultado.");
    fireEvent.change(prompt, { target: { value: "Corrigir causa raiz do frete" } });

    // Opening Orca collapses T3 while preserving the T3 draft; switching tabs also preserves it.
    await press(orcaHead);
    expect(orcaHead.getAttribute("aria-expanded")).toBe("true");
    expect(t3Head.getAttribute("aria-expanded")).toBe("false");
    await press(within(tabs).getByRole("tab", { name: /Mudanças/ }));
    await press(within(tabs).getByRole("tab", { name: /Orca & T3/ }));
    const panelBack = document.querySelector(".dev-bridge") as HTMLElement;
    await press(within(panelBack).getByRole("button", { name: /T3 Code \(MCP\)/ }));
    expect((within(panelBack).getByLabelText("Rodar com T3 Code via MCP") as HTMLTextAreaElement).value).toBe(
      "Corrigir causa raiz do frete",
    );

    // Inline transcript loads on Ler and busy bar can interrupt directly.
    await press(within(panelBack).getByRole("button", { name: "Ler" }));
    expect(await within(panelBack).findByText("ok")).toBeTruthy();
    const stopButtons = within(panelBack).getAllByRole("button", { name: "Interromper" });
    await press(stopButtons[0] as HTMLElement);
    expect(called(scene, "stopSession")[0]).toEqual({ tool: "orca", sessionId: "orca-wrk-1" });
  });

  test("Orca & T3 shows Abrir no T3, sub-thread indicator, Espera você answer card, and Steer/Fila mode toggle", async () => {
    const { scene } = await open({}, undefined, ({ api }) => {
      const t3Session = {
        id: "t3-sub-1",
        tool: "t3" as const,
        kind: "thread" as const,
        title: "Aplicar migração",
        state: "waiting" as const,
        model: "gpt-6.3-astra",
        pendingQuestion: "Executar migração agora?",
        pendingRequestId: "req-mig-1",
        parentThreadId: "t3-root-1",
        canSend: true,
        canStop: true,
      };
      if (api.dev) {
        api.dev.bridge = async () => ({
          state: "ready",
          why: null,
          orca: { state: "not_installed" },
          t3: { state: "ready", running: true, version: "0.2.0", syncedCount: 1 },
          worktree: { linked: false, canActivate: false },
          project: { linked: true, name: "loja" },
          sessions: [t3Session],
          orcaAgents: [],
          canAct: true,
          canDriveOrca: true,
          activeWriter: t3Session,
        });
      }
    });

    const tabs = document.querySelector(".dev-tabs") as HTMLElement;
    await press(within(tabs).getByRole("tab", { name: /Orca & T3/ }));
    const panelEl = document.querySelector(".dev-bridge") as HTMLElement;

    // Subconversa indicator and inline Espera você answer card render automatically.
    expect(within(panelEl).getByText("Subconversa")).toBeTruthy();
    expect(within(panelEl).getByText("Espera você")).toBeTruthy();
    expect(within(panelEl).getByText("Executar migração agora?")).toBeTruthy();

    const answerInput = within(panelEl).getByLabelText("Digite sua resposta…");
    fireEvent.change(answerInput, { target: { value: "Sim, pode rodar" } });
    await press(within(panelEl).getByRole("button", { name: "Responder" }));
    expect(called(scene, "answerPending")[0]).toEqual({
      sessionId: "t3-sub-1",
      requestId: "req-mig-1",
      answer: "Sim, pode rodar",
    });

    // Steer / Fila mode toggle inside the steer input forwards mode: "queue".
    await press(within(panelEl).getByRole("button", { name: "Orientar" }));
    await press(within(panelEl).getByRole("button", { name: "Fila" }));
    const steerInput = within(panelEl).getByLabelText("Envie uma nova orientação…");
    fireEvent.change(steerInput, { target: { value: "Depois rode o lint" } });
    await press(within(panelEl).getByRole("button", { name: "Enviar" }));
    expect(called(scene, "sendSession")[0]).toMatchObject({
      tool: "t3",
      sessionId: "t3-sub-1",
      message: "Depois rode o lint",
      mode: "queue",
    });

    // Abrir no T3 triggers activateT3.
    await press(within(panelEl).getByRole("button", { name: /T3 Code \(MCP\)/ }));
    await press(within(panelEl).getByRole("button", { name: "Abrir no T3" }));
    expect(called(scene, "activateT3")).toHaveLength(1);
  });
});
