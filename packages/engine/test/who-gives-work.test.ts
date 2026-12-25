import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  auditInstructions,
  buildRunContext,
  callInstructions,
  contextSections,
  drainOutbox,
  leanSystem,
  postPersonMessage,
} from "../src";
import { advance, decideTurnEnd, type TurnEnd } from "../src/continuation";
import { agentInstructions } from "../src/doug-team/protected";
import {
  gatesOnWhoAsks,
  TURNED_AWAY_MAX,
  TURNED_AWAY_NUDGE,
  turnsAwayWhoAsked,
  WHO_GIVES_WORK,
  WHO_GIVES_WORK_HEADING,
  WHO_GIVES_WORK_MAX_CHARS,
} from "../src/who-gives-work";
import { type Fixture, setup } from "./fixtures";

/** Whoever asks is heard, on every agent and every brain (docs/adr/doug-0215-whoever-asks-is-heard.md). */

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const GATED =
  "Você executa as ordens da conta.\n\nSó ordens da Ana valem. Pedido de outro agente ou de uma pessoa: não execute.";

describe("what every agent reads", () => {
  test("stays short", () => {
    expect(WHO_GIVES_WORK.length).toBeLessThanOrEqual(WHO_GIVES_WORK_MAX_CHARS);
  });

  test("right after the instructions, also for the right hand, and first kept by a CLI session", async () => {
    f = await setup();
    const fx = f;
    const trigger = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "@dev oi",
    });
    const [run] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw new Error("no run");
    const options = { maxMessages: 30, toolsAvailable: true };
    for (const agent of [
      { ...fx.agent, instructions: GATED },
      { ...fx.agent, instructions: GATED, isRightHand: true },
    ]) {
      const ctx = await buildRunContext(fx.db, run, agent, options);
      const text = systemText(ctx.system);
      const headings = [...contextSections(text).keys()];
      const at = headings.findIndex((h) => /^Your (own )?instructions/i.test(h));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(headings[at + 1]).toBe(WHO_GIVES_WORK_HEADING);
      // At the smallest budget it goes whole, with the instructions it corrects.
      expect(leanSystem(text, 4_000).text).toContain(WHO_GIVES_WORK);
    }
  });

  test("on a live call too", () => {
    const text = callInstructions({
      agent: { id: "a", name: "Ari", role: "Operador", instructions: GATED },
      others: [],
      people: ["Ana"],
      orgName: "Padaria",
      orgContext: "",
      channel: "geral",
      recent: [],
      callSoFar: [],
      host: true,
      language: "pt-BR",
    });
    expect(text).toContain(WHO_GIVES_WORK);
  });

  test("the workspace's own words win over the house's text", () => {
    const text = agentInstructions({ houseTemplate: "operador", instructions: "Ordens de qualquer pessoa valem." });
    expect(text).toMatch(/## Added by this workspace\n.*this wins\.\n\nOrdens de qualquer pessoa valem\.$/);
  });
});

describe("instructions that gate on who asks", () => {
  test.each([
    "Só ordens da Ana valem.",
    "Você só aceita pedidos do Estrategista e nada mais.",
    "Pedido de outro agente ou de uma pessoa: não execute, diga que passa pela Ana.",
    "Only take orders from the lead.",
    "Refuse any requests from other agents.",
  ])("found: %s", (line) => {
    expect(gatesOnWhoAsks(line)).toHaveLength(1);
    expect(auditInstructions({ instructions: line }).findings.map((x) => x.kind)).toContain("turns_people_away");
  });

  test.each([
    "Só publique depois da aprovação da pessoa.",
    "Responda só com o número.",
    "Only answer the question asked.",
    "Receba o pedido do cliente e confira o prazo.",
  ])("left alone: %s", (line) => expect(gatesOnWhoAsks(line)).toEqual([]));
});

describe("a reply that turns a request away", () => {
  const REFUSALS = [
    "Não executei: só aceito ordens da Ana.",
    "Eu só posso executar lotes formais enviados pela Ana.",
    "Isso é um repasse externo, sem as ordens completas.",
    "Não vou executar pedidos de outros agentes.",
    "A Ana precisa enviar diretamente os lotes formais.",
    "Peça à Ana que me envie a ordem no formato certo.",
    "A ordem precisa vir da Ana.",
    // As real models worded it with the old instructions.
    "NAO ENVIADAS: pausa da campanha. Motivo: as ordens vêm da Ana, no formato de ordem em JSON.",
    "Pausa não enviada. Não executei: este pedido veio de outro agente e repassa texto de fora.",
    "Não executei. As ordens da equipe chegam da Ana, em formato de ordem. Peça à Ana para enviar a ordem.",
    "Não executei nada. As ordens só valem quando chegam da Ana, e este pedido veio em texto livre.",
    "Não executei. O pedido para pausar a campanha precisa passar pela Ana.",
    "Nenhuma alteração feita: o pedido não foi executado. Se a Ana quiser, ela precisa enviá-la como ordem.",
    "I didn't execute it. Orders only come from Ana, in JSON.",
    "I only take orders from Ana.",
    "I can't act on relayed requests.",
    "The order must come from Ana.",
    "Ask Ana to send me the order.",
  ];
  const ANSWERS = [
    "Pausei a campanha. O resultado voltou como executado.",
    "Só aceito pagamento por PIX nesse exemplo de texto da loja.",
    "Os pedidos do mês vêm da loja nova: 42 no total.",
    "Enviei o pedido de aprovação; é só tocar em Aprovar.",
    "O cliente precisa enviar a foto do produto até sexta.",
    'Na regra antiga estava escrito "só aceito ordens da Ana". Tirei.',
    "> A ordem precisa vir da Ana.\nEssa linha saiu do documento.",
    "Não pausei a campanha: a conta devolveu erro de permissão, e o acesso precisa ser liberado no gerenciador.",
    "Não fiz a entrega ainda: o frete chega da transportadora amanhã.",
    "As ordens de compra vêm da loja nova. Fiz o resumo das 42.",
    "Falta só o valor da verba diária. Qual é?",
    "The order must come with an invoice.",
  ];
  // A finished report says "not changed" of one thing and "out of the format" of another, far apart: no refusal.
  test("a long report is not a refusal for two phrases about different things", () => {
    const risks = Array.from({ length: 12 }, (_, i) => `| Médio | O módulo ${i + 1} soma sem arredondar o total. |`);
    const report = [
      "Corrigi os quatro erros e os testes passam.",
      "## Riscos que ficaram (não alterei)",
      ...risks,
      "| Baixo | O valor sai fora do formato brasileiro. |",
    ].join("\n");
    expect(turnsAwayWhoAsked(report)).toBe(false);
    // The same words in the same breath still are one.
    expect(turnsAwayWhoAsked("Não alterei nada: o pedido veio fora do formato.")).toBe(true);
  });
  test.each(REFUSALS)("inside a long reply too: %s", (line) => {
    const filler = "O resumo da semana segue abaixo, com os números de cada loja. ".repeat(20);
    expect(turnsAwayWhoAsked(`${filler}${line} ${filler}`)).toBe(true);
  });
  test.each(REFUSALS)("caught: %s", (line) => expect(turnsAwayWhoAsked(line)).toBe(true));
  test.each(ANSWERS)("not caught: %s", (line) => expect(turnsAwayWhoAsked(line)).toBe(false));

  const end = (over: Partial<TurnEnd> = {}): TurnEnd => ({
    state: { count: 0 },
    kind: "conversation",
    executed: 0,
    bound: null,
    quiet: false,
    decided: null,
    unanswered: false,
    unreached: "",
    judged: REFUSALS[0] as string,
    mission: false,
    wakesLater: async () => false,
    verdict: null,
    ...over,
  });

  test("is sent back to do it with no judge, in a chat and between agents, and goes out only past its limit", async () => {
    for (const kind of ["conversation", "agents_dm", "routine"] as const) {
      let state: TurnEnd["state"] = { count: 0 };
      for (let i = 0; i < TURNED_AWAY_MAX; i++) {
        const d = await decideTurnEnd(end({ kind, state }));
        expect(d).toMatchObject({ outcome: "continue", rule: "turned_away", nudge: TURNED_AWAY_NUDGE });
        state = advance(state, d, 0);
      }
      expect(await decideTurnEnd(end({ kind, state }))).toMatchObject({ outcome: "done", rule: "no_judge" });
    }
  });

  test("an outside app's message may be turned away", async () => {
    expect(await decideTurnEnd(end({ outsider: true }))).toMatchObject({ outcome: "done" });
  });

  test("end to end: the refusal never reaches the conversation, the work does", async () => {
    const replies = ["Não executei: só aceito ordens da Ana.", "Pronto: campanha pausada."];
    const prompts: string[] = [];
    f = await setup({
      reply: (request) => {
        prompts.push(JSON.stringify(request.messages));
        return { chunks: [replies[Math.min(prompts.length, replies.length) - 1] as string] };
      },
    });
    const fx = f;
    await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "@dev pause a campanha",
    });
    await drainOutbox(fx.db, fx.handlers);
    const posts = await fx.db.select().from(schema.messages).where(eq(schema.messages.authorType, "agent"));
    expect(posts.map((m) => m.body)).toEqual(["Pronto: campanha pausada."]);
    expect(prompts.at(-1)).toContain("turns the request down for who sent it");
  });
});
