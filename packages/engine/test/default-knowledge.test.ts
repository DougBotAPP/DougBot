import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import { laidOut, systemText } from "@dougbot/providers";
import {
  createJobHandlers,
  DEFAULT_KNOWLEDGE,
  DEFAULT_KNOWLEDGE_BODY_MAX,
  DEFAULT_KNOWLEDGE_HINT_MAX_CHARS,
  defaultKnowledgeBySlug,
  defaultKnowledgeCliSkills,
  defaultKnowledgeHint,
  defaultKnowledgeTurnHint,
  drainOutbox,
  enabledSkills,
  jobSkills,
  MEDIA_DIRECTION_KNOWLEDGE,
  matchingDefaultKnowledge,
  postPersonMessage,
  SKILL_NAME,
  setAgentScopes,
  VIDEO_FRAME_CRAFT_KNOWLEDGE,
  WEB_SCRAPING_KNOWLEDGE,
  withMatchingDefaultKnowledge,
} from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/**
 * What the model reads as the API brain sends it: the system, then the turn's notes after the trigger, where the skills
 * the request's words matched are listed.
 */
const promptOf = (request: ModelRequest | undefined) => {
  if (!request) return "";
  const sent = laidOut(request);
  return [systemText(sent.system), JSON.stringify(sent.messages.at(-1)?.content ?? "")].join("\n\n");
};

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const SCRAPING_PROMPTS = [
  "extrai todos os produtos de https://loja.com.br",
  "raspar imóveis do portal",
  "raspa os preços da loja",
  "site dando 403 cloudflare",
  "scrape prices from this website",
  "playwright network response",
  "arquitetura medalhão bronze silver",
  "coleta os preços desse site pra mim",
  "o cookie _abck some depois de 10 requisições",
  "a página tem __NEXT_DATA__ com tudo",
];
const OTHER_PROMPTS = [
  "oi",
  "prepara o relatório da semana com os números de vendas",
  "cria uma peça visual editorial",
  "pesquisa na web quanto custa hoje lançar um satélite pequeno em órbita baixa e compara as opções",
  "migra os 40 endpoints da API antiga pro formato novo, roda os testes de cada um e abre um PR no fim",
  "faz o deploy do serviço de pagamentos em produção agora",
  "faz o deploy no cloudflare",
  "receita com raspa de limão",
  "pode começar",
];

/** The tool results of every run, in order. */
const toolResults = async () =>
  (await f.db.select().from(schema.agentRunSteps))
    .filter((s) => s.kind === "tool_result")
    .map((s) => s.data as { name: string; content: string; isError: boolean });

/** A workspace skill with this slug, on for the fixture's agent. */
async function workspaceSkill(slug: string, body = "Regras do workspace para coletar.") {
  const [s] = await f.db
    .insert(schema.skills)
    .values({ orgId: f.org.id, slug, name: slug, description: "Do workspace.", body, source: "custom" } as never)
    .returning();
  await f.db.insert(schema.agentSkills).values({ orgId: f.org.id, agentId: f.agent.id, skillId: s?.id as string });
}

describe("every built-in knowledge entry", () => {
  test("is a valid, unique skill name with a short description and a bounded body", () => {
    const slugs = DEFAULT_KNOWLEDGE.map((k) => k.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const k of DEFAULT_KNOWLEDGE) {
      expect(SKILL_NAME.test(k.slug)).toBe(true);
      expect(k.slug.length).toBeLessThanOrEqual(64);
      expect(k.description.trim().length).toBeGreaterThan(0);
      expect(k.description.length).toBeLessThanOrEqual(300);
      expect(k.body.trim().length).toBeGreaterThan(0);
      expect(k.body.length).toBeLessThanOrEqual(DEFAULT_KNOWLEDGE_BODY_MAX);
      expect(defaultKnowledgeBySlug(` ${k.slug.toUpperCase()} `)).toBe(k);
    }
    expect(defaultKnowledgeHint().length).toBeGreaterThan(0);
    expect(defaultKnowledgeHint().length).toBeLessThanOrEqual(DEFAULT_KNOWLEDGE_HINT_MAX_CHARS);
    expect(defaultKnowledgeBySlug("nao-existe")).toBeNull();
  });

  test("keeps to the product's rules: no course links, no CAPTCHA solvers, no automation evasion", () => {
    for (const k of DEFAULT_KNOWLEDGE) {
      const text = [k.body, ...Object.values(k.files ?? {})].join("\n");
      for (const banned of [
        /gabrielgreco\.com/i,
        /curso-de-web-scraping/i,
        /2captcha/i,
        /capsolver/i,
        /anti-captcha/i,
        /disable-blink-features/i,
        /AutomationControlled/i,
        /ignore_default_args/i,
        /--enable-automation/i,
      ])
        expect(text).not.toMatch(banned);
      // It hands steps to people, asks for secrets and delivers files the product's way, and defers to # Approvals.
      expect(text).toContain("browser_ask_person");
      expect(text).toContain("request_secret");
      expect(text).toMatch(/create_artifact|upload_file/);
      expect(text).toContain("# Approvals");
    }
  });
});

describe("web scraping's triggers", () => {
  test("scraping and extraction from the web, in Portuguese and English", () => {
    for (const text of SCRAPING_PROMPTS) expect([text, WEB_SCRAPING_KNOWLEDGE.matches(text)]).toEqual([text, true]);
  });

  test("never ordinary requests", () => {
    for (const text of OTHER_PROMPTS) expect([text, WEB_SCRAPING_KNOWLEDGE.matches(text)]).toEqual([text, false]);
    expect(matchingDefaultKnowledge("   ")).toEqual([]);
  });

  test("a long message is matched in linear time", () => {
    const long = `${"a".repeat(200_000)} extra${"x ".repeat(100_000)}`;
    const started = performance.now();
    WEB_SCRAPING_KNOWLEDGE.matches(long);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("merging with the workspace's skills", () => {
  test("a fresh question can preload one small public guide matched by the question itself", () => {
    const guide = defaultKnowledgeBySlug("oficio-atendimento");
    if (!guide) throw new Error("Missing built-in guide");
    const question = "Qual o prazo do suporte?";
    const loaded = defaultKnowledgeTurnHint([guide], question);
    expect(loaded).toContain(guide.body);
    expect(loaded).not.toContain("load_skill");
    for (const hint of [
      defaultKnowledgeTurnHint([guide]),
      defaultKnowledgeTurnHint([guide], "Qual o dia?"),
      defaultKnowledgeTurnHint([{ ...guide, body: "private" }], question),
      defaultKnowledgeTurnHint([guide, WEB_SCRAPING_KNOWLEDGE], question),
      defaultKnowledgeTurnHint([WEB_SCRAPING_KNOWLEDGE], "raspar os preços do portal"),
    ]) {
      expect(hint).toContain("load_skill");
      expect(hint).not.toContain(guide.body);
      expect(hint).not.toContain("private");
      expect(hint).not.toContain(WEB_SCRAPING_KNOWLEDGE.body);
    }
  });

  test("a workspace skill of the same slug takes its place", () => {
    const text = "raspar os preços do portal";
    expect(withMatchingDefaultKnowledge([], text).map((s) => s.name)).toEqual(["web-scraping"]);
    expect(withMatchingDefaultKnowledge([], "oi")).toEqual([]);
    const own = [{ name: "Web-Scraping", description: "Do workspace." }];
    expect(withMatchingDefaultKnowledge(own, text)).toEqual(own);
    expect(defaultKnowledgeCliSkills(new Set()).map((s) => s.slug)).toEqual(["web-scraping", "local-scripts"]);
    expect(defaultKnowledgeCliSkills(new Set(["WEB-SCRAPING"])).map((s) => s.slug)).toEqual(["local-scripts"]);
    expect(defaultKnowledgeTurnHint([])).toBe("");
    expect(defaultKnowledgeTurnHint([WEB_SCRAPING_KNOWLEDGE])).toBe(
      "# Built-in knowledge\nRelevant default knowledge for this task: load `web-scraping` with `load_skill` before acting. Skip it for a question or a sum this conversation already answers.",
    );
  });
});

describe("the skill tools", () => {
  test("any agent with skills:read loads it with no skill installed; it is never a workspace skill", async () => {
    let step = 0;
    f = await setup({
      skillTools: true,
      reply: () => {
        step++;
        if (step === 1) return { chunks: [], toolUses: [{ name: "load_skill", input: { name: "web-scraping" } }] };
        if (step === 2)
          return {
            chunks: [],
            toolUses: [{ name: "read_skill_file", input: { name: "web-scraping", path: "nada.md" } }],
          };
        if (step === 3)
          return {
            chunks: [],
            toolUses: [{ name: "update_skill", input: { name: "web-scraping", old_text: "a", new_text: "b" } }],
          };
        return { chunks: ["ok"] };
      },
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev raspa os preços da loja https://loja.example",
    });
    await drainOutbox(f.db, f.handlers);

    const request = f.provider.calls[0]?.request as ModelRequest;
    const load = request.tools?.find((t) => t.name === "load_skill");
    expect(load?.description).toContain("built-in knowledge (web-scraping");
    // Matched by the request's words: read after it, with the turn's notes, not in the cached system.
    expect(systemText(laidOut(request).system)).not.toContain("- web-scraping:");
    const prompt = promptOf(request);
    expect(prompt).toContain("# Skills for this request");
    expect(prompt).toContain("- web-scraping:");

    const [loaded, file, update] = await toolResults();
    expect(loaded).toMatchObject({ name: "load_skill", isError: false });
    expect(loaded?.content).toContain('Built-in knowledge "web-scraping" loaded.');
    expect(loaded?.content).toContain("## Integração com o DougBot");
    // The model reads the whole guide, its last part included.
    const sent = f.provider.calls
      .flatMap((c) => c.request.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content)))
      .find((b) => b.type === "tool_result" && b.content.includes('Built-in knowledge "web-scraping" loaded.'));
    expect(sent?.type === "tool_result" ? sent.content : "").toContain("# Parte 6. Limites e entrega");
    expect(file).toMatchObject({ name: "read_skill_file", isError: true });
    expect(file?.content).toBe("No file nada.md in built-in knowledge web-scraping.");
    expect(update).toMatchObject({ name: "update_skill", isError: true });
    expect(update?.content).toContain("is built-in default knowledge and can't be modified directly");
    // Code only: no skill row, and the agent's skills stay its own.
    expect(await f.db.select().from(schema.skills)).toEqual([]);
    expect(await enabledSkills(f.db, f.org.id, f.agent.id)).toEqual([]);
    expect(await jobSkills(f.db, f.org.id, f.agent.id)).toEqual([]);
  });

  test("a workspace skill named web-scraping wins on load_skill and in the list", async () => {
    let step = 0;
    f = await setup({
      skillTools: true,
      reply: () =>
        ++step === 1
          ? { chunks: [], toolUses: [{ name: "load_skill", input: { name: "web-scraping" } }] }
          : { chunks: ["ok"] },
    });
    await workspaceSkill("web-scraping");
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev raspa os preços da loja https://loja.example",
    });
    await drainOutbox(f.db, f.handlers);
    const prompt = systemText(f.provider.calls[0]?.request.system ?? "");
    expect(prompt.match(/^- web-scraping:/gm)?.length).toBe(1);
    expect(prompt).toContain("- web-scraping: Do workspace.");
    const [loaded] = await toolResults();
    expect(loaded?.content).toContain('Skill "web-scraping" (v1) loaded.');
    expect(loaded?.content).toContain("Regras do workspace para coletar.");
    expect(loaded?.content).not.toContain("Built-in knowledge");
  });

  test("without skills:read there is no load_skill, so no built-in knowledge", async () => {
    f = await setup({ skillTools: true, reply: () => ({ chunks: ["ok"] }) });
    await setAgentScopes(f.db, f.owner.id, f.org.id, f.agent.id, [{ connectionId: null, scope: "drive:read" }]);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev raspa os preços da loja https://loja.example",
    });
    await drainOutbox(f.db, f.handlers);
    const request = f.provider.calls[0]?.request;
    expect(request?.tools?.map((t) => t.name) ?? []).not.toContain("load_skill");
    expect(systemText(request?.system ?? "")).not.toContain("web-scraping");
  });
});

describe("in a run", () => {
  test("an API run lists it only when the conversation calls for it, a follow-up included", async () => {
    f = await setup({ skillTools: true, reply: () => ({ chunks: ["ok"] }) });
    const say = async (body: string) => {
      await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
      await drainOutbox(f.db, f.handlers);
      return promptOf(f.provider.calls.at(-1)?.request);
    };
    expect(await say("@dev oi")).not.toContain("- web-scraping:");
    const scraping = await say("@dev extrai todos os produtos de https://loja.com.br");
    // Read with the turn's notes, after the request.
    expect(scraping).toContain("# Skills for this request");
    expect(scraping).toContain("- web-scraping:");
    // The next turn's words alone don't call for it; the conversation still does.
    expect(await say("@dev pode começar")).toContain("- web-scraping:");
  });

  test("a CLI session gets it as a skill folder, and a line in the turn only when the words call for it", async () => {
    f = await setup({ chatTools: true, skillTools: true });
    await cliAgent(f, { model: "auto" });
    const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
    const handlers = createJobHandlers({
      ...f.jobDeps,
      quickAck: true,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id) },
    });
    await post(f, "@dev prepara o relatório da semana");
    await drainOutbox(f.db, handlers);
    const quiet = seen[0];
    expect(quiet?.skills?.map((s) => s.slug)).toEqual(["web-scraping", "local-scripts"]);
    expect(quiet?.skills?.[0]?.body).toBe(WEB_SCRAPING_KNOWLEDGE.body);
    expect(quiet?.thisTurn ?? "").not.toContain("# Built-in knowledge");

    await post(f, "@dev faz um vídeo promo dos nossos óculos");
    await drainOutbox(f.db, handlers);
    const promo = seen.at(-1);
    expect(promo?.skills).toEqual(quiet?.skills);
    expect(promo?.thisTurn ?? "").toContain(defaultKnowledgeTurnHint([MEDIA_DIRECTION_KNOWLEDGE]));
    expect(promo?.thisTurn ?? "").not.toContain("video-frame-craft");

    await post(f, "@dev raspa os preços do portal https://precos.example");
    await drainOutbox(f.db, handlers);
    const scraping = seen.at(-1);
    expect(scraping?.skills?.map((s) => s.slug)).toEqual(["web-scraping", "local-scripts"]);
    expect(scraping?.thisTurn ?? "").toContain(defaultKnowledgeTurnHint([WEB_SCRAPING_KNOWLEDGE]));

    // A trade a message names is said in its turn and never changes the folders: they are read as the CLI starts, so
    // another set would restart it and end what the agent left running in the background.
    await post(f, "@dev responde a avaliação da loja online sobre a troca do pedido");
    await drainOutbox(f.db, handlers);
    const trade = seen.at(-1);
    expect(trade?.skills).toEqual(quiet?.skills ?? []);
    expect(trade?.thisTurn ?? "").toContain("`oficio-loja`");
  });
});

describe("image and video direction", () => {
  const slugs = (text: string) => matchingDefaultKnowledge(text).map((k) => k.slug);
  const guide = MEDIA_DIRECTION_KNOWLEDGE;

  test("short prompts and detailed briefs get direction without a footage editing workflow", () => {
    for (const text of [
      "@doug faz um vídeo promo dos nossos óculos",
      "@rosa cria uma imagem desse perfume",
      "@sony gera um vídeo com motion blur",
      "faz um comercial de 8 segundos pro nosso café em grãos, vertical e sem som",
      "faz pra mim um comercial do café",
      "cria uma imagem do time comercial",
      "faz uma foto da garrafa pra campanha com a frase “Leve a sua.”",
      "gera um video de um barquinho de papel, plano fixo, sem som",
      "anima essa foto",
      "quero uma imagem desse perfume",
      "preciso de um vídeo de lançamento",
      "um teaser do app",
      "@rosa, um comercial de 12s dos nossos óculos",
      "vídeo pra minha marca",
      "uma foto do nosso café",
      "geração de vídeo por IA",
      "cria uma ilustração da mascote",
      "gera um vídeo em montagem rápida com legendas",
      "create a product video with a match cut",
      "só o prompt para uma imagem em aquarela",
      "Create a 12-second, 16:9 luxury eyewear commercial",
      "Make a video from this photo",
      "generate two product images",
    ]) {
      expect(slugs(text), text).toContain(guide.slug);
      expect(slugs(text), text).not.toContain("video-frame-craft");
    }
    expect(slugs("gera um vídeo e edita o reel com ele")).toEqual([guide.slug, "video-frame-craft"]);
    expect(slugs("edita esse vídeo\ncria uma imagem pra capa")).toEqual([guide.slug, "video-frame-craft"]);
  });

  test("does not turn reading, editing, business and programming requests into generation briefs", () => {
    for (const text of [
      "oi",
      "transcreve o vídeo",
      "quero ver o vídeo de ontem",
      "edita o vídeo que mandei",
      "cria uma legenda para essa foto",
      "faz uma montagem do vídeo de ontem",
      "faz a análise da foto",
      "gera um resumo do vídeo",
      "faz uma proposta comercial",
      "cria uma estratégia para o time comercial",
      "o que faz o gerente comercial?",
      "gera a imagem Docker",
      "make a transcript of this video",
      "crie uma tarefa\nveja a imagem",
      "x ".repeat(100_000),
    ]) {
      expect(guide.matches(text), text.slice(0, 100)).toBe(false);
    }
  });

  test("bounded, replaceable by the workspace and available on a fresh and a resumed turn", () => {
    const text = "cria uma foto de produto";
    expect(Buffer.byteLength(guide.body)).toBeLessThanOrEqual(4096);
    expect(defaultKnowledgeTurnHint(matchingDefaultKnowledge(text), text)).toContain(guide.body);
    expect(defaultKnowledgeTurnHint(matchingDefaultKnowledge(text))).toContain(guide.slug);
    const own = [{ name: guide.slug, description: "Da agência." }];
    expect(withMatchingDefaultKnowledge(own, text)).toEqual(own);
    expect(defaultKnowledgeCliSkills(new Set([guide.slug]), text).map((k) => k.slug)).not.toContain(guide.slug);
  });

  test("a plain agent can read the direction behind a short request without installing anything", async () => {
    let step = 0;
    f = await setup({
      skillTools: true,
      reply: () =>
        ++step === 1
          ? { chunks: [], toolUses: [{ name: "load_skill", input: { name: guide.slug } }] }
          : { chunks: ["ok"] },
    });
    await post(f, "@dev faz um vídeo promo dos nossos óculos");
    await drainOutbox(f.db, f.handlers);
    const first = promptOf(f.provider.calls[0]?.request);
    expect(first).toContain(`- ${guide.slug}:`);
    expect(first).not.toContain("- video-frame-craft:");
    expect((await toolResults())[0]?.content).toContain(guide.body);
    expect(await enabledSkills(f.db, f.org.id, f.agent.id)).toEqual([]);
  });
});

describe("video frame craft triggers and delivery", () => {
  test("matches video, lettering, motion blur, and SONY studio prompts in linear time without matching OTHER_PROMPTS", () => {
    const prompts = [
      "Edita esse vídeo em reels seguindo a referência frame a frame",
      "Quero lettering a lettering e motion blur igual ao vídeo de ref",
      "@sony ajusta a decupagem e chama analyze_reference_video",
    ];
    for (const text of prompts) expect([text, VIDEO_FRAME_CRAFT_KNOWLEDGE.matches(text)]).toEqual([text, true]);
    for (const text of OTHER_PROMPTS) {
      expect([text, VIDEO_FRAME_CRAFT_KNOWLEDGE.matches(text)]).toEqual([text, false]);
    }
    const long = `${"a".repeat(200_000)} ${"x ".repeat(50_000)}`;
    const started = performance.now();
    expect(VIDEO_FRAME_CRAFT_KNOWLEDGE.matches(long)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("long-form review includes the handoff and stays out of book and film questions", () => {
    const guide = VIDEO_FRAME_CRAFT_KNOWLEDGE;
    for (const prompt of [
      "Monte o episódio por capítulos",
      "Revisar trechos por cenas",
      "Revisa o storyboard",
      "Edit the film in chapters",
    ]) {
      expect(guide.matches(prompt), prompt).toBe(true);
    }
    for (const prompt of [
      "Qual é o filme?",
      "Revisar capítulos do livro",
      "Quando sai o episódio?",
      "Revisar trechos do contrato",
    ]) {
      expect(guide.matches(prompt), prompt).toBe(false);
    }
    for (const term of [
      '"kind":"chapter"',
      "film:",
      "set_review_brief",
      "read_review",
      "trechos aprovados",
      "medição parcial",
    ])
      expect(guide.body).toContain(term);
  });

  test("stands for video workspaces while keeping defaultKnowledgeCliSkills(new Set()) unchanged", () => {
    const sonyStanding = "Produtora de reels verticais.\nYou are SONY (@sony), Editora de vídeo.";
    expect(defaultKnowledgeCliSkills(new Set()).map((s) => s.slug)).toEqual(["web-scraping", "local-scripts"]);
    expect(defaultKnowledgeCliSkills(new Set(), sonyStanding).map((s) => s.slug)).toEqual([
      "web-scraping",
      "local-scripts",
      "video-frame-craft",
    ]);
  });

  test("98 enabled DB skills plus standing video workspace keeps video-frame-craft inside SKILLS_MAX_PER_AGENT and preserves # Available skills", async () => {
    f = await setup({ chatTools: true, skillTools: true });
    await cliAgent(f, { model: "auto" });
    await f.db.update(schema.agents).set({ role: "Editora de vídeo" }).where(eq(schema.agents.id, f.agent.id));
    for (let i = 0; i < 98; i++) {
      await workspaceSkill(`studio-skill-${String(i).padStart(2, "0")}`, `Regra ${i}.`);
    }
    const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
    const handlers = createJobHandlers({
      ...f.jobDeps,
      quickAck: true,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id) },
    });
    await post(f, "@dev edita esse vídeo");
    await drainOutbox(f.db, handlers);
    const turn = seen.at(-1);
    expect(turn?.skills?.length).toBeLessThanOrEqual(100);
    expect(turn?.skills?.map((s) => s.slug)).toContain("video-frame-craft");
    expect(turn?.system).toContain("# Available skills");
  });
});
