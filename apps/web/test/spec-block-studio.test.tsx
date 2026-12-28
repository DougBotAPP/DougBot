import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup, fireEvent, within } from "@testing-library/react";
import { ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { onScreen, renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
});

async function renderSpecBlock(title: string, spec: Record<string, unknown>) {
  const state = seedState();
  const api = createFakeApi(state);
  const blockStates = new Map<string, { state: Record<string, unknown>; rev: number }>();
  const replies: string[] = [];
  const openings: { version: number; index: number }[] = [];

  api.artifacts.blockState = async (_orgId, id, version) => {
    const entry = blockStates.get(`${id}@${version}`) ?? { state: {}, rev: 0 };
    return { id, version, state: { ...entry.state }, changes: {}, rev: entry.rev };
  };
  api.artifacts.setBlockState = async (_orgId, id, version, values) => {
    const key = `${id}@${version}`;
    const prev = blockStates.get(key) ?? { state: {}, rev: 0 };
    const next = { state: { ...prev.state, ...values }, rev: prev.rev + 1 };
    blockStates.set(key, next);
    return { id, version, state: { ...next.state }, changes: {}, rev: next.rev };
  };
  api.artifacts.reply = async (_orgId, _id, text, _clientId, opening) => {
    replies.push(text);
    if (opening) openings.push(opening);
    return { id: `msg-${replies.length}` };
  };

  const created = await api.artifacts.create(ORG_ID, {
    title,
    channelId: ENG_ID,
    content: { kind: "block", spec },
  });
  state.messages.push({
    id: `m-${created.id}`,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ATLAS_ID },
    body: "Pronto:",
    mentionedAgentIds: [],
    agentRunId: `r-${created.id}`,
    meta: { artifacts: [{ id: created.id, version: 1 }] },
    createdAt: new Date().toISOString(),
  });

  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(10);
  const block = document.querySelector<HTMLElement>(".live-block");
  if (!block) throw new Error("SpecBlock card did not render");
  return { block, replies, openings, blockStates };
}

const ice = { artifactId: "8686acda-3991-4ba7-836a-54988cea9701", sourceInMs: 200, sourceOutMs: 1450, label: "Gelo" };
const coffee = {
  artifactId: "e526cfcb-4112-478e-9af0-26018ae65e82",
  sourceInMs: 2500,
  sourceOutMs: 4400,
  label: "Café",
  zoom: 1.4,
};
const openingsSpec = {
  parts: [
    {
      type: "hooks",
      name: "gancho",
      label: "Escolha a abertura",
      items: [
        { angle: "Preparo", text: "Primeiro, o gelo.", cuts: [ice, coffee] },
        { angle: "Detalhe", text: "Parece caramelo?", cuts: [coffee, { ...ice, caption: "É um latte." }] },
        { angle: "Resultado", text: "Café ou sobremesa?", cuts: [{ ...ice, sourceInMs: 800, zoom: 1.2 }, ice] },
      ],
    },
  ],
};

test("switching hooks previews real source cuts locally and sends just the confirmed edit", async () => {
  const restore = onScreen(".sb-opening");
  try {
    const { block, replies, openings, blockStates } = await renderSpecBlock("Latte", openingsSpec);
    const scope = within(block);
    const tap = async (name: RegExp) => {
      fireEvent.click(scope.getByRole("button", { name }));
      await settle();
    };
    const videos = Array.from(block.querySelectorAll("video"));
    expect(videos.length).toBe(2);
    const [first, second] = videos;
    if (!first || !second) throw new Error("Missing footage");
    expect(first.getAttribute("src")).toContain(`/artifacts/${ice.artifactId}/file?version=1`);
    for (const video of videos) {
      Object.defineProperties(video, { duration: { value: 8 }, readyState: { value: 1 } });
      fireEvent.loadedMetadata(video);
    }
    await settle();
    expect(first.currentTime).toBe(0.2);
    expect(first.paused).toBe(true);
    await tap(/Detalhe/);
    expect(block.querySelector("video")).toBe(second);
    expect(second.currentTime).toBe(2.5);
    expect(second.style.transform).toBe("scale(1.4)");
    expect(second.paused).toBe(true);
    await tap(/^Tocar$|^Play$/);
    expect(second.paused).toBe(false);
    await tap(/^Pausar$|^Pause$/);
    expect(second.paused).toBe(true);
    await tap(/^Tocar$|^Play$/);
    second.currentTime = 4.4;
    fireEvent.timeUpdate(second);
    await settle();
    expect(second.paused).toBe(true);
    expect(first.paused).toBe(false);
    expect(scope.getByText("É um latte.")).toBeTruthy();
    fireEvent.ended(first);
    await settle();
    expect(first.paused).toBe(true);
    await tap(/Resultado/);
    expect(block.querySelectorAll("video")).toHaveLength(1);
    expect(first.currentTime).toBe(0.8);
    await tap(/^2\. Gelo/);
    expect(first.currentTime).toBe(0.2);
    expect(replies).toEqual([]);
    expect(blockStates.size).toBe(0);
    await tap(/Usar esta abertura|Use this opening/);
    expect(openings).toEqual([{ version: 1, index: 2 }]);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Café ou sobremesa?");
    expect(replies[0]).not.toContain(ice.artifactId);
    expect(first.paused).toBe(true);
  } finally {
    restore();
  }
});

test("a short, unavailable source stops the preview and allows a different hook without a reply", async () => {
  const restore = onScreen(".sb-opening");
  try {
    const { block, replies } = await renderSpecBlock("Latte", openingsSpec);
    const video = block.querySelector("video");
    if (!video) throw new Error("Missing preview");
    Object.defineProperty(video, "duration", { value: 0.1 });
    fireEvent.loadedMetadata(video);
    await settle();
    const scope = within(block);
    const use = scope.getByRole("button", { name: /Usar esta abertura|Use this opening/ });
    expect(use.hasAttribute("disabled")).toBe(true);
    fireEvent.click(scope.getByRole("button", { name: /Detalhe/ }));
    await settle();
    expect(use.hasAttribute("disabled")).toBe(false);
    expect(replies).toEqual([]);
  } finally {
    restore();
  }
});

test("what-if in a reply: tap cups, change price, try two scenarios and reset without sending", async () => {
  const { block, replies } = await renderSpecBlock("Café Aurora", {
    compute: { saldo: "vagas*(preco-15)-360" },
    parts: [
      { type: "stat", label: "Saldo", value: "saldo", format: "brl" },
      { type: "slider", name: "vagas", label: "Vagas", min: 0, max: 12, value: 10, pictogram: "cup" },
      { type: "slider", name: "preco", label: "Preço", min: 35, max: 95, step: 5, value: 60, format: "brl" },
    ],
    whatIf: [
      { label: "E se vierem só 6?", set: { vagas: 6 } },
      { label: "E se cobrar R$ 75?", set: { preco: 75 } },
    ],
  });
  const scope = within(block);
  const button = (name: string | RegExp) => scope.getByRole("button", { name });
  const tap = async (name: string | RegExp) => {
    fireEvent.click(button(name));
    await settle(4);
  };
  const filled = () => scope.getAllByRole("button", { pressed: true, name: /^Vagas:/ }).length;
  expect(filled()).toBe(10);
  expect(scope.getByText("R$ 90")).toBeTruthy();
  expect(scope.queryByRole("button", { name: /Restaurar|Reset/ })).toBeNull();
  await tap("E se vierem só 6?");
  expect(filled()).toBe(6);
  expect(scope.getByText("R$ -90")).toBeTruthy();
  await tap("E se cobrar R$ 75?");
  expect(scope.getByText("R$ 0")).toBeTruthy();
  await tap("Vagas: 12");
  expect(filled()).toBe(12);
  expect(button("Vagas + 1").hasAttribute("disabled")).toBe(true);
  await tap("Vagas − 1");
  expect(filled()).toBe(11);
  fireEvent.change(scope.getByRole("slider"), { target: { value: "55" } });
  await settle(4);
  expect(scope.getByText("R$ 80")).toBeTruthy();
  await tap(/Restaurar|Reset/);
  expect(scope.queryByRole("button", { name: /Restaurar|Reset/ })).toBeNull();
  expect(scope.getByText("R$ 90")).toBeTruthy();
  expect(filled()).toBe(10);
  expect(scope.getByRole("slider").getAttribute("aria-valuetext")).toBe("R$ 60");
  expect(replies).toEqual([]);
});

describe("CHESS creative studio UI in Web SpecBlock", () => {
  test("IdeasDeck filters by format, toggles card selection and dispatches selected handoff", async () => {
    const { block, replies } = await renderSpecBlock("Mesa de Pautas", {
      parts: [
        {
          type: "ideas",
          name: "pautas",
          label: "Pautas da semana",
          note: "14 referências",
          items: [
            {
              id: "i1",
              format: "Carrossel · 6 lâminas",
              funnel: "Topo",
              title: "Café gelado não é café velho com gelo.",
              thesis: "Quebra objeção de amargor.",
              signal: "Alta em buscas",
              owner: "Rosa",
              selected: true,
            },
            {
              id: "i2",
              format: "Reels · 36s",
              funnel: "Meio",
              title: "ASMR da extração de madrugada",
              owner: "Sony",
              selected: false,
            },
          ],
        },
      ],
    });

    const scope = within(block);
    expect(scope.getByText("Desenvolver 1 pauta selecionada")).toBeTruthy();

    // Filter to Reels only -> Carrossel card disappears from DOM
    fireEvent.click(scope.getByRole("button", { name: "Reels" }));
    await settle(4);
    expect(scope.queryByText("Café gelado não é café velho com gelo.")).toBeNull();
    expect(scope.getByText("ASMR da extração de madrugada")).toBeTruthy();

    // Select Reels card while filtered -> count becomes 2
    fireEvent.click(scope.getByRole("checkbox", { name: /ASMR da extração de madrugada/i }));
    await settle(4);
    expect(scope.getByText("2 de 2 selecionadas")).toBeTruthy();

    const cta = scope.getByRole("button", { name: "Desenvolver 2 pautas selecionadas" });
    fireEvent.click(cta);
    await settle(4);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Café gelado não é café velho com gelo.");
    expect(replies[0]).toContain("ASMR da extração de madrugada");
  });

  test("Hooks + editable Slides + Instagram Feed preview + inline caption editing work live", async () => {
    const { block, replies } = await renderSpecBlock("Carrossel Cold Brew", {
      parts: [
        {
          type: "hooks",
          name: "gancho",
          label: "Escolha o gancho",
          items: [
            { angle: "Contraintuitivo", text: "Gancho Alfa.", recommended: true },
            { angle: "Curiosidade", text: "Gancho Beta." },
          ],
        },
        {
          type: "slides",
          label: "Lâminas",
          editable: true,
          preview: "instagram",
          account: "@cafeaurora",
          items: [
            { tag: "Capa", title: "{gancho}", text: "Cold brew 16h.", art: "copo macro" },
            { tag: "Mito", title: "Gelo quente oxida", text: "Libera amargor.", art: "split" },
          ],
        },
        {
          type: "copy",
          label: "Legenda",
          editable: true,
          preview: "instagram",
          text: `{gancho}\n\n${"Extração lenta a frio sem ácido e sem açúcar. ".repeat(4)}`,
        },
        {
          type: "actions",
          buttons: [{ label: "Aprovar e mandar pra Rosa", say: "Enviar pra Rosa: {gancho}", primary: true }],
        },
      ],
    });

    const scope = within(block);
    expect(scope.getAllByText("Gancho Alfa.").length).toBeGreaterThanOrEqual(2);

    // Switch hook -> updates cover slide & caption live
    fireEvent.click(scope.getByRole("radio", { name: /Curiosidade/i }));
    await settle(4);
    expect(scope.getAllByText("Gancho Beta.").length).toBeGreaterThanOrEqual(2);

    // Click Slide 02 to open inline editor and update headline
    fireEvent.click(scope.getByRole("button", { name: /02 · Mito/i }));
    await settle(4);
    const titleInput = screen().getByLabelText("Título na lâmina") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Expresso + gelo perde sabor" } });
    await settle(4);
    expect(scope.getByText("Expresso + gelo perde sabor")).toBeTruthy();

    // Switch to Feed preview -> checks "... mais" truncation & full-hook visibility hint
    fireEvent.click(scope.getByRole("radio", { name: "Preview Feed" }));
    await settle(4);
    expect(scope.getByText("@cafeaurora")).toBeTruthy();
    expect(scope.getByRole("button", { name: "… mais" })).toBeTruthy();
    expect(scope.getAllByText('Gancho inteiro visível antes do "… mais"').length).toBeGreaterThanOrEqual(1);

    // Click handoff CTA -> sends selected hook + inline edit note
    fireEvent.click(scope.getByRole("button", { name: "Aprovar e mandar pra Rosa" }));
    await settle(4);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Enviar pra Rosa: Gancho Beta.");
    expect(replies[0]).toContain("Expresso + gelo perde sabor");
  });

  test("Timeline switches cleanly between Storyboard and clean Teleprompter reading mode", async () => {
    const { block } = await renderSpecBlock("Roteiro Reels", {
      parts: [
        {
          type: "timeline",
          label: "Reels · 36s",
          pace: "Ritmo rápido",
          style: "Estilo Sony",
          teleprompter: true,
          items: [
            {
              time: "00–03s",
              stage: "Gancho",
              text: "O problema não era o gelo.",
              note: "Close no copo",
              screen: "NÃO ERA O GELO",
            },
            { time: "03–12s", stage: "Prova", text: "Aqui extraímos por 16 horas.", note: "B-roll torre" },
          ],
        },
      ],
    });

    const scope = within(block);
    expect(scope.getByText("Close no copo")).toBeTruthy();
    expect(scope.getByText("NÃO ERA O GELO")).toBeTruthy();

    fireEvent.click(scope.getByRole("radio", { name: "Modo Teleprompter" }));
    await settle(4);
    expect(scope.queryByText("Close no copo")).toBeNull();
    expect(scope.queryByText("NÃO ERA O GELO")).toBeNull();
    expect(scope.getByText("O problema não era o gelo.")).toBeTruthy();
    expect(scope.getByText("Aqui extraímos por 16 horas.")).toBeTruthy();
  });

  test("ScheduleGrid, ArtReview Safe Zone, ScopeBuilder, Checklist & MeetingActions render and respond interactively", async () => {
    const { block, replies } = await renderSpecBlock("Estúdio Completo", {
      compute: {
        total: "round(escopo * (1 - desc / 100), 0)",
      },
      parts: [
        {
          type: "schedule_grid",
          name: "grade",
          label: "Semana",
          account: "@cafeaurora",
          days: ["Seg", "Ter", "Qua"],
          published: [{ title: "Antigo 1" }],
          items: [
            { id: "g1", day: "Seg", title: "Post A", format: "Carrossel", selected: true },
            { id: "g2", day: "Ter", title: "Post B", format: "Reels", selected: true },
          ],
        },
        {
          type: "art_review",
          name: "arte",
          label: "Prancheta Rosa",
          variants: [
            { id: "v1", label: "Editorial", title: "Cold Brew" },
            { id: "v2", label: "Creme", title: "16h" },
          ],
        },
        {
          type: "scope_builder",
          name: "escopo",
          label: "Módulos",
          items: [
            { id: "m1", title: "Módulo Alpha", price: 1000, selected: true },
            { id: "m2", title: "Módulo Beta", price: 2000, selected: true },
          ],
        },
        { type: "slider", name: "desc", label: "Desconto", min: 0, max: 20, value: 0, format: "pct" },
        { type: "stat", label: "Final", value: "total", format: "brl" },
        {
          type: "checklist",
          name: "chk",
          items: [{ id: "c1", text: "Subir arte", owner: "Rosa", status: "pending" }],
        },
      ],
    });

    const scope = within(block);
    // Toggle ScheduleGrid -> Raio-X 3x3
    fireEvent.click(scope.getByRole("radio", { name: "Raio-X 3x3" }));
    await settle(4);
    expect(scope.getByText("NOVA #1")).toBeTruthy();
    expect(scope.getByText("Publicado")).toBeTruthy();

    // Toggle ArtReview Safe Zone + drop quick pin + request revision
    fireEvent.click(scope.getByRole("button", { name: "Mostrar Safe Zone" }));
    await settle(4);
    expect(scope.getByText("Topo HUD")).toBeTruthy();
    fireEvent.click(scope.getByRole("button", { name: "Subir headline 12%" }));
    await settle(4);
    fireEvent.click(scope.getByRole("button", { name: "Pedir ajustes (1)" }));
    await settle(4);
    expect(replies[0]).toContain("Subir headline 12%");

    // Toggle Checklist item pending -> done -> unlocks approve launch
    fireEvent.click(scope.getByRole("button", { name: /Subir arte/i }));
    await settle(4);
    expect(scope.getByRole("button", { name: "Liberar publicação" })).toBeTruthy();
  });

  test("the editing styles are optional: the agent can be asked to choose, once, before any card", async () => {
    const { block, replies } = await renderSpecBlock("Estilos de edição", {
      parts: [
        {
          type: "video_templates",
          recommended: "b",
          items: [
            { id: "a", name: "Papel", aspect: "9:16", previewUrl: "/video-templates/editorial-papel.webp" },
            { id: "b", name: "Lettering", aspect: "9:16", previewUrl: "/video-templates/lettering-gigante.webp" },
          ],
        },
      ],
    });
    const buttons = within(block).getAllByRole("button");
    const choose = within(block).getByRole("button", { name: "Escolher por mim" });
    const use = within(block).getAllByRole("button", { name: "Usar estilo" });
    expect(use).toHaveLength(2);
    expect(buttons.indexOf(choose)).toBeLessThan(buttons.indexOf(use[0] as HTMLElement));
    fireEvent.click(choose);
    await settle(4);
    expect(replies).toEqual(["Pode escolher o estilo por mim e seguir com a edição."]);
    expect(choose.hasAttribute("disabled")).toBe(true);
  });
});
