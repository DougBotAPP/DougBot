import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { ApiError } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { type DevScene, devChanges, devLoose, devPull, devScene } from "./dev-scene";
import { ORG_ID } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** The page at the width of a computer: what stands beside what follows its own width, which a test's DOM has none of. */
async function open(
  over: Partial<DevScene> = {},
  search = "",
  before?: (made: Awaited<ReturnType<typeof devScene>>) => void,
) {
  const made = await devScene(over);
  before?.(made);
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1100 });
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
    await open({}, "", ({ api }) => {
      const fail = async () => Promise.reject(new Error("down"));
      Object.assign(api.dev as object, { changes: fail, pull: fail });
    });
    expect(within(panel()).getAllByRole("button", { name: "Tentar de novo" })).toHaveLength(1);
  });

  test("the address names the request the page chose, so reloading or sharing it opens the same one", async () => {
    const { router } = (await open()) as unknown as { router: { state: { location: { search: { m?: string } } } } };
    expect(router.state.location.search.m).toBeTruthy();
  });

  test("the panes are tabs the arrows walk, each with the panel it opens", async () => {
    await open();
    const tabs = [...document.querySelectorAll<HTMLElement>(".dev-tabs [role=tab]")];
    expect(tabs.map((t) => t.tabIndex).sort()).toEqual([-1, 0]);
    const on = tabs.find((t) => t.getAttribute("aria-selected") === "true") as HTMLElement;
    expect(document.getElementById(on.getAttribute("aria-controls") ?? "")?.getAttribute("role")).toBe("tabpanel");
  });

  test("a new request: its project and who leads come first, and the folder goes with who has it", async () => {
    const asked: unknown[] = [];
    await open({}, "", ({ api }) => {
      const create = api.missions.create;
      api.missions.create = async (org, input) => {
        asked.push(input);
        return create(org, input);
      };
    });
    await press(document.querySelectorAll(".dev-side__new button")[0] as Element);
    expect(within(dialog()).getByLabelText("Projeto").textContent).toContain("acme/loja");
    expect(within(dialog()).getByLabelText("Quem lidera").textContent).toContain("Junin");
    const goal = within(dialog()).getByRole("textbox", { name: "O que você quer que façam?" });
    await act(async () => void fireEvent.change(goal, { target: { value: "Filtro na busca" } }));
    await press(within(dialog()).getByRole("button", { name: "Começar o pedido" }));
    expect(asked).toHaveLength(1);
    const { goal: said, folder, repo } = asked[0] as { goal: string; folder?: string; repo?: string };
    // Where the agent's own folder isn't known, the repository comes to it first.
    expect(folder ? folder === "projetos/loja" : repo === "acme/loja").toBe(true);
    expect(said).toBe("Filtro na busca");
  });

  test("the first request brings a repository of GitHub's, and gives the agent GitHub in the same form", async () => {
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
    await press(screen().getAllByRole("button", { name: "Novo pedido" })[0] as Element);
    await press(within(dialog()).getByLabelText("Projeto"));
    await press(screen().getByRole("option", { name: /acme\/vitrine/ }));
    const goal = within(dialog()).getByRole("textbox", { name: "O que você quer que façam?" });
    await act(async () => void fireEvent.change(goal, { target: { value: "Filtro na busca" } }));
    await press(within(dialog()).getByRole("button", { name: "Começar o pedido" }));
    expect(asked).toMatchObject([{ repo: "acme/vitrine" }]);
    expect(asked[0]?.giveAccess).toBeUndefined();
    expect(within(dialog()).getByRole("alert").textContent).toContain("ainda não tem acesso ao GitHub");
    await press(within(dialog()).getByRole("button", { name: "Liberar e começar" }));
    expect(asked[1]).toMatchObject({ repo: "acme/vitrine", giveAccess: true });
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
    expect(within(rail).getByRole("button", { name: "Novo pedido" })).toBeTruthy();
  });

  test("the computer is off: said by its name, with no buttons that would fail", async () => {
    await open({ changes: devChanges({ state: "offline", changes: null }) });
    expect(document.querySelector(".dev-work")?.textContent).toContain("Mac mini está desligado");
    expect(within(panel()).queryByRole("button", { name: /Commit/ })).toBeNull();
  });

  test("nothing yet: one way to begin", async () => {
    await open({}, "", ({ api }) => {
      api.missions.list = async () => ({ missions: [], counts: { active: 0, waitingYou: 0, closed: 0 } });
    });
    expect(screen().getByText("Peça algo e acompanhe o código aqui")).toBeTruthy();
    expect(document.querySelector(".dev-pull")).toBeNull();
  });

  test("a GitHub issue becomes the request's goal, with its address", async () => {
    const { scene } = await open();
    await press(document.querySelectorAll(".dev-side__new button")[1] as Element);
    expect(called(scene, "issues")[0]).toMatchObject({ repo: "acme/loja" });
    await press(within(dialog()).getByText("Cupom aceita letra minúscula"));
    const goal = within(dialog()).getByRole("textbox", { name: "O que você quer que façam?" }) as HTMLTextAreaElement;
    expect(goal.value).toContain("Cupom aceita letra minúscula");
    expect(goal.value).toContain("https://github.com/acme/loja/issues/88");
  });
});
