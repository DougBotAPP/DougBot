import { describe, expect, test } from "bun:test";
import {
  buildPipelineSteps,
  classifyContentBlock,
  compileBlockForPortalCard,
  formatPortalWeekLabel,
  isApprovalAction,
  type PersistedPipelineState,
  PIPELINE_STATE,
  pipelineWords,
  readPipelineState,
} from "../src/blocks/pipeline";
import { type BlockPart, type BlockSpec, parseBlockSpec } from "../src/blocks/spec";

/**
 * A content block's next step, read the same way by the server and the apps (docs/adr/doug-0152-jev-content-pipeline.md):
 * what kind of work a block holds, which buttons approve it, what a card in Gestão carries of it (every edit the
 * person made), the steps it shows and the words it uses.
 */

const spec = (parts: BlockPart[]): BlockSpec => parseBlockSpec({ parts });

const CAROUSEL = spec([
  { type: "tags", items: ["Carrossel", "Instagram"] },
  {
    type: "hooks",
    name: "gancho",
    items: [
      { angle: "Dor", text: "Seu café esfria antes da reunião?", recommended: true },
      { angle: "Curiosidade", text: "O segredo do espresso perfeito" },
    ],
  },
  {
    type: "slides",
    name: "laminas",
    editable: true,
    account: "@cafeaurora",
    items: [
      { tag: "Capa", title: "{gancho}", text: "Arraste para o lado", art: "Foto da xícara em close" },
      { title: "Grão certo", text: "Arábica do Sul de Minas", art: "Mão segurando grãos" },
      { tag: "CTA", title: "Peça já", text: "Link na bio" },
    ],
  },
  { type: "copy", name: "legenda", editable: true, text: "Legenda original do post" },
  { type: "actions", buttons: [{ label: "Aprovar e mandar pra Rosa", say: "Aprovado", primary: true }] },
]);

const REEL_SCRIPT = spec([
  { type: "hook", text: "Três erros no seu espresso" },
  {
    type: "timeline",
    name: "roteiro",
    pace: "rápido",
    style: "selfie",
    items: [
      { time: "0:00", stage: "Gancho", text: "Você moe o café na hora?", note: "close no moedor" },
      { time: "0:05", stage: "Erro 1", text: "Água fervendo queima o grão", screen: "92 graus" },
      { time: "0:12", stage: "CTA", text: "Salva para a próxima" },
    ],
  },
  { type: "copy", text: "Legenda do reel" },
]);

const CUT_REVIEW = spec([
  {
    type: "timeline",
    name: "corte",
    reviewable: true,
    items: [
      { time: "0:00", text: "Abertura com o logo" },
      { time: "0:04", text: "Barista prepara o espresso" },
      { time: "0:09", text: "Cliente sorri" },
    ],
  },
]);

const ART_REVIEW = spec([
  { type: "tags", items: ["Carrossel"] },
  {
    type: "art_review",
    name: "arte",
    account: "@cafeaurora",
    variants: [
      { id: "a", label: "Escura", title: "Seu café merece mais", tone: "dark" },
      { id: "b", label: "Clara", title: "Café de verdade", tone: "light" },
    ],
  },
]);

const AD = spec([
  {
    type: "ad_preview",
    platform: "meta",
    account: "@cafeaurora",
    headline: "Leve 2, pague 1",
    body: "Só nesta semana",
    cta: "Comprar",
    format: "Reels",
    art: "Vídeo vertical do balcão",
  },
]);

const POSTER = spec([
  { type: "poster", eyebrow: "Novidade", title: "Cold brew chegou", sub: "Gelado o dia todo", art: "Copo suado" },
]);

const SCHEDULE = spec([
  {
    type: "schedule_grid",
    name: "grade",
    account: "@cafeaurora",
    items: [
      { id: "a", day: "2026-12-15", title: "Carrossel dos grãos", format: "Carrossel", owner: "Rosa" },
      { id: "b", day: "2026-12-16", title: "Reels do barista", format: "Reels", owner: "Sony" },
      { id: "c", day: "2026-12-17", title: "Story da promoção", format: "Story", funnel: "Fundo" },
    ],
  },
]);

const IDEAS = spec([
  {
    type: "ideas",
    name: "ideias",
    items: [
      { id: "i1", format: "Carrossel", title: "Mitos do café", thesis: "Desfazer crenças", selected: true },
      { id: "i2", format: "Reels", title: "Bastidores da torra" },
    ],
  },
]);

const DRAFT = spec([
  {
    type: "channel_draft",
    channel: "linkedin",
    text: "Dezembro chegou com café novo na torra.",
  },
]);

const EMAIL_REPLY = spec([
  {
    type: "channel_draft",
    channel: "email",
    to: "contato@imobiliaria.example",
    subject: "Re: Gracias por contactar con nosotros",
    text: "Buenas tardes: ¿sigue disponible el piso?",
  },
]);

describe("what a block holds (classifyContentBlock)", () => {
  test("each kind of content, its post type and the stage its work starts at", () => {
    const read = (s: BlockSpec, title?: string) => {
      const c = classifyContentBlock(s, title);
      return [c.applicable, c.contentKind, c.portalType, c.initialStage];
    };
    expect(read(CAROUSEL)).toEqual([true, "carousel", "carousel", "copy"]);
    expect(read(POSTER)).toEqual([true, "image", "image", "copy"]);
    expect(read(REEL_SCRIPT)).toEqual([true, "reel", "reel", "copy"]);
    expect(read(CUT_REVIEW)).toEqual([true, "reel", "reel", "review"]);
    expect(read(ART_REVIEW)).toEqual([true, "carousel", "carousel", "review"]);
    expect(read(AD)).toEqual([true, "ad", "reel", "copy"]);
    expect(read(SCHEDULE)).toEqual([true, "schedule", "image", "ideation"]);
    expect(read(IDEAS)).toEqual([true, "ideas", "image", "ideation"]);
    expect(read(DRAFT)).toEqual([true, "channel_draft", "image", "copy"]);
    // A reply by e-mail, WhatsApp or Slack is a message, never a piece with Produção and Gestão behind it.
    expect(read(EMAIL_REPLY)[0]).toBe(false);
    for (const channel of ["whatsapp", "slack"] as const)
      expect(classifyContentBlock(spec([{ type: "channel_draft", channel, text: "Oi, tudo certo?" }])).applicable).toBe(
        false,
      );
  });

  test("the account a part names and the block's tags come along", () => {
    const c = classifyContentBlock(CAROUSEL);
    expect(c.accountHint).toBe("@cafeaurora");
    expect(c.tags).toEqual(["Carrossel", "Instagram"]);
    expect(classifyContentBlock(ART_REVIEW, "Capa").accountHint).toBe("@cafeaurora");
  });

  test("plain copy and hooks take their post type from tags and title", () => {
    const copy = (tags: string[]) =>
      spec([...(tags.length ? [{ type: "tags" as const, items: tags }] : []), { type: "copy", text: "Texto" }]);
    expect(classifyContentBlock(copy(["Story"])).contentKind).toBe("story");
    expect(classifyContentBlock(copy(["Carrossel"])).contentKind).toBe("carousel");
    expect(classifyContentBlock(copy(["Reels"])).contentKind).toBe("reel");
    expect(classifyContentBlock(copy([])).contentKind).toBe("image");
    // The title speaks for the post when the tags don't, accents and capitals aside.
    expect(classifyContentBlock(spec([{ type: "copy", text: "x" }]), "Roteiro do Vídeo").portalType).toBe("reel");
    const hooks = spec([
      {
        type: "hooks",
        name: "g",
        items: [
          { angle: "a", text: "b" },
          { angle: "c", text: "d" },
        ],
      },
    ]);
    expect(classifyContentBlock(hooks, "Lâmina de stories").contentKind).toBe("story");
    expect(classifyContentBlock(hooks, "Lâmina").contentKind).toBe("carousel");
  });

  test("a story poster is a story, an ad's post type follows its format", () => {
    expect(classifyContentBlock(POSTER, "Story do cold brew").portalType).toBe("story");
    const adOf = (format: string) =>
      classifyContentBlock(spec([{ type: "ad_preview", account: "@x", headline: "h", format }])).portalType;
    expect(adOf("Carrossel")).toBe("carousel");
    expect(adOf("Imagem única")).toBe("image");
  });

  test("blocks with no content to produce: a calculator, a form, a table and chart, a sector card", () => {
    const calculator = spec([
      { type: "slider", name: "preco", label: "Preço", min: 0, max: 100, value: 50 },
      { type: "stat", label: "Margem", value: "preco * 2" },
    ]);
    const form = spec([
      { type: "choice", name: "quem", label: "Quem leva", options: ["Ana", "Bia"] },
      { type: "field", name: "nota", label: "Nota" },
      { type: "switch", name: "ok", label: "Confirmado" },
    ]);
    const data = spec([
      { type: "table", columns: [{ label: "Mês", key: "m" }], rows: [{ m: "jan" }] },
      { type: "chart", chart: "bar", items: [{ label: "a", value: "1" }] },
    ]);
    const sector = spec([
      { type: "source", service: "calendar", title: "Agenda" },
      { type: "agenda", items: [{ time: "10:00", title: "Call" }] },
    ]);
    for (const s of [calculator, form, data, sector]) {
      expect(classifyContentBlock(s, "Carrossel de números")).toMatchObject({
        applicable: false,
        contentKind: "other",
      });
    }
  });
});

describe("which buttons approve (isApprovalAction)", () => {
  test("approvals in Portuguese and English, with or without what they send", () => {
    for (const label of [
      "Aprovar copy",
      "Aprovar e mandar pra Rosa",
      "Pode subir no card",
      "Approve script",
      "Aprovado ✅",
      "Jogar no cronograma",
      "Send to Sony",
    ]) {
      expect(isApprovalAction(label)).toBe(true);
    }
    expect(isApprovalAction("OK", "pode subir no card da semana")).toBe(true);
  });

  test("asking for changes, another version or nothing is never an approval", () => {
    for (const label of [
      "Outra versão",
      "Pedir ajustes",
      "Ajustar cena",
      "Descartar",
      "Revise",
      "Cancelar",
      "Refazer",
    ]) {
      expect(isApprovalAction(label)).toBe(false);
    }
    // What the button sends counts too: an approval that asks for a change isn't one.
    expect(isApprovalAction("Aprovar", "mas ajuste o título antes")).toBe(false);
    expect(isApprovalAction("Ver detalhes")).toBe(false);
  });

  test("the work a button sends never flips its label", () => {
    // Edited slide text full of words that ask for changes is still an approval of that text.
    expect(isApprovalAction("Aprovar copy", "Aprovado: ajuste de texto com cancelar e escolher")).toBe(true);
    expect(
      isApprovalAction("Aprovar e enviar agora", "Aprovado envio em email [Cancelar assinatura]: revise o plano"),
    ).toBe(true);
    // And "aprovado" somewhere in what a button sends doesn't make it approve.
    expect(isApprovalAction("Outra versão", "Quero outra versão do texto aprovado")).toBe(false);
    expect(isApprovalAction("Ver detalhes", "Detalhes da lâmina: texto aprovado ontem")).toBe(false);
  });

  test("a negated approval is never one", () => {
    expect(isApprovalAction("Desaprovar", "Desaprovar")).toBe(false);
    expect(isApprovalAction("Reprovar copy", "Reprovado: refazer o gancho")).toBe(false);
    expect(isApprovalAction("Não aprovar")).toBe(false);
    expect(isApprovalAction("Disapprove")).toBe(false);
    expect(isApprovalAction("Unapprove")).toBe(false);
    expect(isApprovalAction("", "Desaprovado: arte fora da marca")).toBe(false);
  });

  test("a button with no label is read by how its message opens", () => {
    expect(isApprovalAction("", 'Arte aprovada na direção "Ajuste de luz".')).toBe(true);
    expect(isApprovalAction("", 'Agendar grade da semana no Cronograma: [seg] Reels: "Ajustes"')).toBe(true);
    expect(isApprovalAction("", "Checklist 100% pronto. Pode liberar publicação.")).toBe(true);
    expect(isApprovalAction("", "Ajustes na arte: aprovado o resto")).toBe(false);
    expect(isApprovalAction("", 'Opção escolhida (A): "Aprovada"')).toBe(false);
    expect(isApprovalAction("", null)).toBe(false);
  });
});

describe("what a card in Gestão carries (compileBlockForPortalCard)", () => {
  test("the hook switched live, sparse slide edits and the edited caption all reach the card", () => {
    const state = {
      gancho: "O segredo do espresso perfeito",
      laminas: { "1": { title: "Grão do Cerrado", art: "Close nos grãos torrados, luz quente" } },
      legenda: "Legenda editada pela Ana com emoji ☕",
    };
    const out = compileBlockForPortalCard(CAROUSEL, state, "Carrossel do café", "pt-BR");
    const edits = [
      "O segredo do espresso perfeito",
      "Grão do Cerrado",
      "Close nos grãos torrados, luz quente",
      "Legenda editada pela Ana com emoji ☕",
    ];
    const kept = edits.filter((e) => out.description.includes(e));
    expect(kept.length / edits.length).toBe(1);
    expect(out.caption).toBe("Legenda editada pela Ana com emoji ☕");
    // The cover's title was `{gancho}`: it reads the hook picked now, not the recommended one.
    expect(out.description).toContain("**01 [Capa] O segredo do espresso perfeito**");
    expect(out.description).not.toContain("Seu café esfria antes da reunião?");
    // What wasn't edited stays as the agent wrote it.
    expect(out.description).toContain("Arábica do Sul de Minas");
    expect(out.description).toContain("Arte: Foto da xícara em close");
    expect(out.description).not.toContain("Legenda original do post");
    expect(out).toMatchObject({ slidesCount: 3, hasArtNotes: true, accountHint: "@cafeaurora" });
    expect(out.title).toBe("Carrossel do café");
    expect(out.summary.length).toBeLessThanOrEqual(500);
  });

  test("a generic title gives way to the hook, an empty one to the first slide's", () => {
    expect(compileBlockForPortalCard(CAROUSEL, {}, "Carrossel", "pt-BR").title).toBe(
      "Seu café esfria antes da reunião?",
    );
    expect(compileBlockForPortalCard(POSTER, {}, "", "pt-BR").title).toBe("Cold brew chegou");
    expect(compileBlockForPortalCard(spec([{ type: "copy", text: "Só legenda" }]), {}, "", "en").title).toBe(
      "Approved content",
    );
  });

  test("a script's beats, its notes and screens, and the scenes flagged in a cut's review", () => {
    const script = compileBlockForPortalCard(REEL_SCRIPT, {}, "Reels dos erros", "pt-BR");
    expect(script.scenesCount).toBe(3);
    expect(script.description).toContain("### Roteiro\nRitmo: rápido\nEstilo: selfie");
    expect(script.description).toContain("**[0:00] Gancho**\nVocê moe o café na hora?\nNota: close no moedor");
    expect(script.description).toContain("**[0:05] Erro 1**\nÁgua fervendo queima o grão\nTela: 92 graus");
    expect(script.description).toContain("### Gancho\n**Três erros no seu espresso**");

    const cut = compileBlockForPortalCard(
      CUT_REVIEW,
      { corte: { flagged: { "1": "Encurtar 2s", "2": "1" } } },
      "Corte final",
      "pt-BR",
    );
    expect(cut.description).toContain("**[0:04]**\nBarista prepara o espresso\nCorte: Encurtar 2s");
    // A scene flagged with no note asks for its review in words.
    expect(cut.description).toContain("**[0:09]**\nCliente sorri\nCorte: Revisar esta cena");
    expect(cut.description).not.toContain("Abertura com o logo\nCorte");
  });

  test("only the schedule's chosen posts and the chosen ideas go, with their days and owners", () => {
    const grid = compileBlockForPortalCard(SCHEDULE, { grade: { selected: ["a", "c"] } }, "Semana", "pt-BR");
    expect(grid.selectedScheduleItems.map((i) => i.id)).toEqual(["a", "c"]);
    expect(grid.selectedScheduleItems[0]).toEqual({
      id: "a",
      day: "2026-12-15",
      title: "Carrossel dos grãos",
      format: "Carrossel",
      owner: "Rosa",
    });
    expect(grid.selectedScheduleItems[1]).toMatchObject({ funnel: "Fundo" });
    expect(grid.description).toContain("· 2026-12-15: Carrossel dos grãos (Carrossel · Rosa)");
    expect(grid.description).not.toContain("Reels do barista");
    // Nothing chosen in the state: every item the agent didn't mark off.
    expect(compileBlockForPortalCard(SCHEDULE, {}, "Semana", "pt-BR").selectedScheduleItems).toHaveLength(3);

    const ideas = compileBlockForPortalCard(IDEAS, {}, "Ideias", "pt-BR");
    expect(ideas.selectedIdeas).toEqual([
      { id: "i1", title: "Mitos do café", format: "Carrossel", thesis: "Desfazer crenças" },
    ]);
    const both = compileBlockForPortalCard(IDEAS, { ideias: ["i1", "i2"] }, "Ideias", "pt-BR");
    expect(both.selectedIdeas.map((i) => i.id)).toEqual(["i1", "i2"]);
  });

  test("an ad, a draft for a channel and an art review's chosen variant and pins", () => {
    const ad = compileBlockForPortalCard(AD, {}, "Anúncio", "pt-BR");
    expect(ad.description).toContain("Título: Leve 2, pague 1");
    expect(ad.description).toContain("Chamada: Comprar");
    expect(ad.description).toContain("Arte: Vídeo vertical do balcão");

    const draft = compileBlockForPortalCard(DRAFT, {}, "Post no LinkedIn", "pt-BR");
    expect(draft.caption).toBe("Dezembro chegou com café novo na torra.");
    expect(draft.title).toBe("Post no LinkedIn");

    const art = compileBlockForPortalCard(
      ART_REVIEW,
      { arte: { variant: "b", pins: [{ x: 10, y: 80, note: "Logo maior" }] } },
      "Arte",
      "pt-BR",
    );
    expect(art.description).toContain("Clara");
    expect(art.description).toContain("Café de verdade");
    expect(art.description).toContain("· (10%, 80%) Logo maior");
    expect(art.title).toBe("Café de verdade");
    expect(art.hasArtNotes).toBe(true);
  });

  test("a block that can't compile still gives a card with its title", () => {
    const broken = { parts: [{ type: "nonsense" }] } as unknown as BlockSpec;
    expect(compileBlockForPortalCard(broken, {}, "Post especial de natal", "pt-BR").title).toBe(
      "Post especial de natal",
    );
  });
});

describe("the steps a block shows (buildPipelineSteps)", () => {
  const status = (steps: ReturnType<typeof buildPipelineSteps>) => steps.map((s) => `${s.id}:${s.status}`);
  const persisted = (over: Partial<PersistedPipelineState>): PersistedPipelineState => ({
    contentKind: "carousel",
    stage: "copy",
    executions: [],
    ...over,
  });

  test("copy, then production with its producer, then review, then Gestão", () => {
    const before = buildPipelineSteps("carousel", "copy", false, "pt-BR");
    expect(before.map((s) => s.label)).toEqual(["Copy", "Produção", "Revisão", "Gestão"]);
    expect(status(before)).toEqual(["copy:current", "production:upcoming", "review:upcoming", "portal:upcoming"]);

    const approved = buildPipelineSteps("carousel", "copy", true, "pt-BR", "Rosa");
    expect(status(approved)).toEqual(["copy:done", "production:current", "review:upcoming", "portal:upcoming"]);
    expect(approved.find((s) => s.id === "production")?.ownerHint).toBe("Rosa");
    expect(approved.find((s) => s.id === "copy")?.ownerHint).toBeUndefined();
  });

  test("a card or a producer kept puts it on production at least; a post sent puts it on the last step", () => {
    const card = buildPipelineSteps("carousel", "copy", false, "pt-BR", null, persisted({ cardId: "c-abc123" }));
    expect(status(card)).toEqual(["copy:done", "production:current", "review:upcoming", "portal:upcoming"]);
    const withAgent = buildPipelineSteps("carousel", "copy", false, "pt-BR", null, persisted({ agentName: "Ana" }));
    expect(withAgent.find((s) => s.id === "production")?.ownerHint).toBe("Ana");

    const review = buildPipelineSteps("carousel", "review", false, "pt-BR");
    expect(status(review)).toEqual(["copy:done", "production:done", "review:current", "portal:upcoming"]);
    const sent = buildPipelineSteps(
      "carousel",
      "review",
      false,
      "pt-BR",
      null,
      persisted({ stage: "review", cardId: "c-abc123", postId: "p-1" }),
    );
    expect(status(sent)).toEqual(["copy:done", "production:done", "review:done", "portal:current"]);
  });

  test("a reel's steps and a schedule's, in both languages", () => {
    expect(buildPipelineSteps("reel", "copy", false, "pt-BR").map((s) => s.label)).toEqual([
      "Roteiro",
      "Edição",
      "Revisão",
      "Gestão",
    ]);
    expect(buildPipelineSteps("reel", "copy", false, "en").map((s) => s.label)).toEqual([
      "Script",
      "Edit",
      "Review",
      "Gestão",
    ]);
    const schedule = buildPipelineSteps("schedule", "ideation", true, "pt-BR");
    expect(schedule.map((s) => s.label)).toEqual(["Grade", "Copy", "Produção", "Gestão"]);
    expect(status(schedule)[1]).toBe("copy:current");
  });
});

describe("a week's label (formatPortalWeekLabel)", () => {
  test("the days in Portuguese and in English, across a month too", () => {
    const week = { name: "Semana 3", week: { from: "2026-12-15", to: "2026-12-21" } };
    expect(formatPortalWeekLabel(week, "pt-BR")).toBe("Semana 3 · 15 a 21 dez");
    expect(formatPortalWeekLabel(week, "en")).toBe("Semana 3 · Dec 15 to 21");
    const across = { name: "Virada", week: { from: "2026-12-29", to: "2027-01-04" } };
    expect(formatPortalWeekLabel(across, "pt-BR")).toBe("Virada · 29 dez a 04 jan");
    expect(formatPortalWeekLabel(across, "en")).toBe("Virada · Dec 29 to Jan 4");
  });

  test("a name that already says its days, a list with no week and a broken week stay as they are", () => {
    const named = { name: "Semana 15 a 21 dez", week: { from: "2026-12-15", to: "2026-12-21" } };
    expect(formatPortalWeekLabel(named, "pt-BR")).toBe("Semana 15 a 21 dez");
    expect(formatPortalWeekLabel({ name: "Ideias soltas" }, "pt-BR")).toBe("Ideias soltas");
    expect(formatPortalWeekLabel({ name: "X", week: null }, "en")).toBe("X");
    expect(formatPortalWeekLabel({ name: "X", week: { from: "2026-13-01", to: "nope" } }, "pt-BR")).toBe("X");
  });
});

describe("the words (pipelineWords)", () => {
  /** Every string the words give, the functions called with the values the apps pass. */
  function everyString(value: unknown, out: string[] = []): string[] {
    if (typeof value === "string") out.push(value);
    else if (typeof value === "function") {
      for (const arg of [0, 1, 2, 12, null, "Rosa"]) everyString((value as (a: unknown) => unknown)(arg), out);
    } else if (value && typeof value === "object") for (const v of Object.values(value)) everyString(v, out);
    return out;
  }

  test("no semicolon and no em dash in any word, in either language", () => {
    for (const locale of ["pt-BR", "en"]) {
      const words = everyString(pipelineWords(locale));
      expect(words.length).toBeGreaterThan(100);
      expect(words.filter((w) => w.includes(";"))).toEqual([]);
      expect(words.filter((w) => w.includes("—"))).toEqual([]);
    }
  });

  test("both languages have the same words, and plurals agree with their number", () => {
    const keys = (v: unknown): string[] =>
      v && typeof v === "object"
        ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x).map((sub) => `${k}.${sub}`)])
        : [];
    expect(keys(pipelineWords("pt-BR"))).toEqual(keys(pipelineWords("en")));
    const pt = pipelineWords("pt-BR");
    expect(pt.actions.batch_schedule_cards(1)).toBe("Criar 1 card no cronograma");
    expect(pt.actions.batch_schedule_cards(3)).toBe("Criar 3 cards no cronograma");
    expect(pt.actions.handoff_and_card("Rosa")).toBe("Criar card e passar para Rosa");
    expect(pipelineWords("en").createdCards(1)).toBe("1 card created");
  });

  test("reuses frozen locale singletons", () => {
    const pt = pipelineWords("pt-BR");
    const en = pipelineWords("en-US");
    expect(pipelineWords("pt")).toBe(pt);
    expect(pipelineWords("es")).toBe(en);
    expect(Object.isFrozen(pt)).toBe(true);
    expect(Object.isFrozen(pt.actions)).toBe(true);
    expect(Object.isFrozen(en)).toBe(true);
    expect(Object.isFrozen(en.card)).toBe(true);
  });
});

describe("the pipeline kept in a block's state (readPipelineState)", () => {
  test("reads what the server kept and drops what isn't well formed", () => {
    const kept = readPipelineState({
      [PIPELINE_STATE]: {
        contentKind: "carousel",
        stage: "copy",
        approvedAt: "2026-12-08T10:00:00Z",
        awaitingNextStep: true,
        cardId: "c-abc123",
        taskNumber: 7,
        lastSource: "jev",
        lastConfidence: 0.91,
        executions: [
          { id: "e1", action: "handoff_and_card", at: "2026-12-08T10:01:00Z", by: "u1", cardId: "c-abc123" },
          { id: "e2", action: "launch_rocket", at: "x", by: "u1" },
          "nonsense",
        ],
      },
    });
    expect(kept).toMatchObject({
      contentKind: "carousel",
      stage: "copy",
      awaitingNextStep: true,
      cardId: "c-abc123",
      taskNumber: 7,
      lastSource: "jev",
      lastConfidence: 0.91,
    });
    expect(kept?.executions.map((e) => e.id)).toEqual(["e1"]);
    expect(readPipelineState({ [PIPELINE_STATE]: { contentKind: "rocket", stage: "copy" } })).toBeNull();
    expect(readPipelineState({})).toBeNull();
    expect(readPipelineState(null)).toBeNull();
  });
});
