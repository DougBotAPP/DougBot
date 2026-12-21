import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, schema } from "@dougbot/db";
import { compileAndSealHouseCraft, upgradeHouseBundle } from "../scripts/build-house-craft";
import {
  BOT_CRAFT_QA_TOOLS,
  checkAdCampaign,
  checkEngineeringDelivery,
  checkFinancialDoc,
  checkSeoPage,
  checkSocialPiece,
  checkTrendReport,
  craftToolsForAgent,
  createBotCraftToolSource,
  createToolGateway,
  creativeStudioPlaybook,
  dougAgents,
  insertMessage,
  isValidBrazilTaxId,
  openHouseBundle,
  STUDIO_HEADINGS,
  sealedBundleVersion,
  type ToolContext,
} from "../src";
import { designFindings, type PageMeasure } from "../src/design-check";
import { TEST_DOUG_TEAM_TEXTS } from "./doug-team-texts";
import { type Fixture, setup } from "./fixtures";

/*
 * Deterministic 10x QA gates and studio playbooks for all default Doug team bots
 * (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md).
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

describe("MAX & CHESS: check_social_piece", () => {
  test("passes a crisp Instagram carousel with brand isolation and clean schedule", () => {
    const res = checkSocialPiece({
      platform: "instagram_carousel",
      brand: "Café Aurora",
      other_brands: ["Vento Sul", "Clínica Vida"],
      caption:
        "3 erros no preparo do espresso que deixam o café amargo.\n\nDeslize para ajustar moagem, temperatura e extração hoje mesmo. Salve para consultar na máquina.",
      slides: [
        { headline: "Seu espresso sai amargo?", body: "Veja os 3 ajustes que resolvem em 1 minuto." },
        { headline: "1. Moagem fina demais", body: "Extração acima de 34s queima notas doces." },
        { headline: "Salve e teste amanhã", body: "Comente 'GUIA' para receber a tabela completa." },
      ],
      hashtags: ["#cafeaurora", "#espresso", "#cafeespecial"],
      scheduled_iso: ["2026-12-20T09:00:00Z", "2026-12-21T18:00:00Z"],
    });
    expect(res.pass).toBe(true);
    expect(res.fixes).toEqual([]);
    expect(res.score).toBeGreaterThanOrEqual(90);
  });

  test("catches cross-brand contamination, AI clichés, slide wall-of-text, and 48h schedule gaps", () => {
    const res = checkSocialPiece({
      platform: "instagram_carousel",
      brand: "Café Aurora",
      other_brands: ["Vento Sul"],
      caption: "No mundo digital de hoje, descubra o segredo para a Vento Sul alavancar seus resultados!",
      slides: [
        { headline: "Capa", body: Array.from({ length: 65 }, (_, i) => `palavra${i}`).join(" ") },
        { headline: "Fim", body: "Ok" },
      ],
      scheduled_iso: ["2026-12-20T09:00:00Z", "2026-12-24T09:00:00Z"],
    });
    expect(res.pass).toBe(false);
    const fixCodes = res.fixes.map((x) => x.code);
    expect(fixCodes).toContain("cross_brand_leak");
    expect(fixCodes).toContain("ai_cliche");
    expect(fixCodes).toContain("slide_wall_of_text");
    expect(res.looks.map((x) => x.code)).toContain("queue_gap_48h");
  });
});

describe("MARK & QG Tráfego: check_ad_campaign", () => {
  test("verifies unit economics math and catches LLM arithmetic hallucinations, policy violations, and missing UTMs", () => {
    const bad = checkAdCampaign({
      platform: "meta",
      daily_budget: 200,
      days: 30,
      monthly_cap: 5000,
      spend: 1000,
      revenue: 3000,
      conversions: 20,
      clicks: 500,
      impressions: 25000,
      gross_margin_pct: 50,
      claimed_roas: 5.2,
      claimed_cpa: 25,
      creatives: [
        {
          concept: "dor",
          primary_text: "Você está acima do peso? Fature R$ 10 mil garantido em 7 dias!!!",
          headline: "Título longo demais que ultrapassa facilmente o limite de 40 caracteres da Meta",
          destination_url: "https://example.com/oferta",
        },
      ],
    });
    expect(bad.pass).toBe(false);
    expect(bad.calculated.roas).toBe(3);
    expect(bad.calculated.cpa).toBe(50);
    expect(bad.calculated.ctrPct).toBe(2);
    expect(bad.calculated.cpc).toBe(2);
    expect(bad.calculated.breakEvenRoas).toBe(2);
    const codes = bad.fixes.map((x) => x.code);
    expect(codes).toContain("budget_cap_exceeded");
    expect(codes).toContain("math_mismatch_roas");
    expect(codes).toContain("math_mismatch_cpa");
    expect(codes).toContain("policy_personal_attribute");
    expect(codes).toContain("policy_prohibited_guarantee");
    expect(codes).toContain("headline_too_long");
    expect(codes).toContain("missing_utm_params");

    const good = checkAdCampaign({
      platform: "meta",
      daily_budget: 100,
      days: 30,
      monthly_cap: 3500,
      spend: 1000,
      revenue: 4000,
      conversions: 25,
      claimed_roas: 4.0,
      claimed_cpa: 40,
      creatives: [
        {
          concept: "prova-social",
          primary_text: "Veja como 40 equipes reduziram retrabalho no fechamento.",
          headline: "Teste grátis por 7 dias",
          destination_url: "https://example.com/?utm_source=meta&utm_medium=cpc&utm_campaign=q4&utm_content=prova1",
        },
        {
          concept: "comparativo",
          primary_text: "Planilha manual vs painel em tempo real.",
          headline: "Compare os números",
          destination_url: "https://example.com/?utm_source=meta&utm_medium=cpc&utm_campaign=q4&utm_content=comp1",
        },
        {
          concept: "demo",
          primary_text: "Em 90 segundos você vê o fluxo completo.",
          headline: "Assista à demo curta",
          destination_url: "https://example.com/?utm_source=meta&utm_medium=cpc&utm_campaign=q4&utm_content=demo1",
        },
      ],
    });
    expect(good.pass).toBe(true);
    expect(good.calculated.distinctConcepts).toBe(3);
  });
});

describe("JUNIN: check_engineering_delivery", () => {
  test("catches leaked secrets, SQL interpolation, missing test proof, and passes verified clean diffs", () => {
    const syntheticStripeKey = ["sk", "live", "1234567890abcdefghijklmn"].join("_");
    const bad = checkEngineeringDelivery({
      diff_or_code: [
        "+++ b/src/auth.ts",
        `+const key = "${syntheticStripeKey}";`,
        "+const q = `SELECT * FROM users WHERE id = $" + "{userId}`;",
        "+console.log('debug');",
      ].join("\n"),
      changed_files: ["src/auth.ts"],
      checks_run: [{ command: "bun test", exit_code: 1 }],
    });
    expect(bad.pass).toBe(false);
    const codes = bad.fixes.map((x) => x.code);
    expect(codes).toContain("secret_in_code");
    expect(codes).toContain("sql_string_interpolation");
    expect(codes).toContain("verification_failed");
    expect(bad.looks.map((x) => x.code)).toContain("debug_leftovers");

    const good = checkEngineeringDelivery({
      diff_or_code: "+++ b/src/price.ts\n+export const total = (a: number, b: number) => a + b;\n",
      changed_files: ["src/price.ts"],
      checks_run: [
        { command: "bun run typecheck", exit_code: 0 },
        { command: "bun test src/price.test.ts", exit_code: 0 },
      ],
      plain_summary: "Corrigimos o cálculo do desconto no checkout para evitar centavos sobrando.",
    });
    expect(good.pass).toBe(true);
    expect(good.score).toBe(100);
  });
});

describe("KIARA: check_financial_doc", () => {
  test("validates CPF/CNPJ mod-11, cent-exact sums, and blocks paused clients or math mismatches", () => {
    expect(isValidBrazilTaxId("52998224725")).toBe(true);
    expect(isValidBrazilTaxId("11.222.333/0001-81")).toBe(true);
    expect(isValidBrazilTaxId("111.111.111-11")).toBe(false);
    expect(isValidBrazilTaxId("12345678900")).toBe(false);

    const bad = checkFinancialDoc({
      kind: "invoice",
      client_status: "paused",
      items: [
        { description: "Gestão mensal", quantity: 1, unit_price: 2500 },
        { description: "Extras", quantity: 2, unit_price: 150.5 },
      ],
      claimed_total: 2900,
      due_date: "2026-01-10",
      today_iso: "2026-12-19",
      tax_id: "12345678900",
    });
    expect(bad.pass).toBe(false);
    expect(bad.computed.total).toBe(2801);
    const codes = bad.fixes.map((x) => x.code);
    expect(codes).toContain("paused_client_blocked");
    expect(codes).toContain("total_mismatch");
    expect(codes).toContain("invalid_tax_id");
    expect(codes).toContain("due_date_in_past");
    expect(codes).toContain("missing_payment_method");

    const good = checkFinancialDoc({
      kind: "invoice",
      client_status: "active",
      items: [{ description: "Retainer mensal", quantity: 1, unit_price: 3500 }],
      discount: 200,
      claimed_subtotal: 3500,
      claimed_total: 3300,
      due_date: "2026-12-23",
      today_iso: "2026-12-19",
      tax_id: "11.222.333/0001-81",
      payment_method: "PIX CNPJ 11.222.333/0001-81",
    });
    expect(good.pass).toBe(true);
    expect(good.computed.total).toBe(3300);
  });
});

describe("JOÃO: check_seo_page & NINA: check_trend_report & ROSA: cliché font check", () => {
  test("check_seo_page detects noindex, missing H1, broken JSON-LD, and passes well-structured HTML", () => {
    const bad = checkSeoPage({
      html: `<html><head><meta name="robots" content="noindex"><script type="application/ld+json">{bad json</script></head><body><p>Oi</p></body></html>`,
    });
    expect(bad.pass).toBe(false);
    const codes = bad.fixes.map((x) => x.code);
    expect(codes).toContain("missing_title");
    expect(codes).toContain("missing_meta_description");
    expect(codes).toContain("robots_noindex");
    expect(codes).toContain("missing_h1");
    expect(codes).toContain("broken_jsonld");

    const bodyWords = Array.from({ length: 150 }, (_, i) => `conteudo${i}`).join(" ");
    const good = checkSeoPage({
      html: `<!doctype html><html><head>
        <title>Café Aurora: Grãos Especiais Torrados na Hora</title>
        <meta name="description" content="Descubra grãos especiais 100% arábica torrados semanalmente com entrega em todo o Brasil e assinatura flexível para casa ou escritório.">
        <link rel="canonical" href="https://cafeaurora.example.com/graos">
        <meta property="og:title" content="Café Aurora">
        <meta property="og:description" content="Grãos especiais">
        <meta property="og:image" content="https://cafeaurora.example.com/og.jpg">
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Café Aurora"}</script>
      </head><body><h1>Grãos Especiais</h1><h2>Torra semanal</h2><img src="a.jpg" alt="Café moído"><p>${bodyWords}</p></body></html>`,
    });
    expect(good.pass).toBe(true);
    expect(good.score).toBe(100);
  });

  test("check_trend_report blocks missing sources and stale trends", () => {
    const bad = checkTrendReport({
      today_iso: "2026-12-19",
      window_days: 30,
      items: [
        { topic: "IA em vídeo", why_trending: "Cresceu 300%", sources: [], published_date: "2026-09-01" },
        { topic: "IA em vídeo", why_trending: "Repetido", sources: ["not-a-url"] },
      ],
    });
    expect(bad.pass).toBe(false);
    const codes = bad.fixes.map((x) => x.code);
    expect(codes).toContain("missing_source_url");
    expect(codes).toContain("stale_trend");
    expect(codes).toContain("duplicate_topic");

    const good = checkTrendReport({
      today_iso: "2026-12-19",
      window_days: 30,
      items: [
        {
          topic: "Carrosséis editoriais contínuos no Instagram",
          why_trending: "Criadores de design reportam maior retenção por swipe contínuo.",
          sources: ["https://example.com/post-1", "https://example.com/post-2"],
          published_date: "2026-12-12",
          content_angle: "Mostrar bastidor panorâmico da torrefação em 5 lâminas.",
        },
      ],
    });
    expect(good.pass).toBe(true);
    expect(good.score).toBe(100);
  });

  test("ROSA designFindings flags cliché system fonts like Arial/Roboto", () => {
    const measure: PageMeasure = {
      truncated: false,
      slides: [
        {
          w: 1080,
          h: 1350,
          texts: [
            {
              t: "Título genérico",
              layer: "title",
              box: [80, 120, 800, 120],
              cut: false,
              clipped: false,
              font: "Arial",
              size: 64,
              color: [255, 255, 255, 1],
              bg: [10, 10, 10],
              deco: false,
              parent: -1,
            },
          ],
        },
      ],
    };
    const findings = designFindings(measure, 1);
    expect(findings.some((x) => x.message.includes("Arial"))).toBe(true);
  });
});

describe("every default Doug team bot has a 10x studio playbook and scoped QA tools", () => {
  test("all 19 default Doug team agents map to a non-empty studio playbook", () => {
    const agents = dougAgents();
    expect(agents.length).toBeGreaterThanOrEqual(19);
    for (const a of agents) {
      const playbook = creativeStudioPlaybook({ handle: a.handle, houseTemplate: a.handle });
      expect(playbook.length).toBeGreaterThan(100);
    }
    expect(Object.keys(STUDIO_HEADINGS)).toEqual(
      expect.arrayContaining([
        "doug",
        "social-media",
        "rosa",
        "junin",
        "mark",
        "chess",
        "sony",
        "kiara",
        "joao",
        "nina",
      ]),
    );
  });

  test("role-scoped tool source grants each default bot its deterministic QA gates", async () => {
    expect(craftToolsForAgent({ handle: "social-media", houseTemplate: "social-media" }).map((t) => t.name)).toContain(
      "check_social_piece",
    );
    expect(craftToolsForAgent({ handle: "mark", houseTemplate: "mark" }).map((t) => t.name)).toContain(
      "check_ad_campaign",
    );
    expect(craftToolsForAgent({ handle: "junin", houseTemplate: "junin" }).map((t) => t.name)).toContain(
      "check_engineering_delivery",
    );
    expect(craftToolsForAgent({ handle: "kiara", houseTemplate: "kiara" }).map((t) => t.name)).toContain(
      "check_financial_doc",
    );
    expect(craftToolsForAgent({ handle: "joao", houseTemplate: "joao" }).map((t) => t.name)).toContain(
      "check_seo_page",
    );
    expect(craftToolsForAgent({ handle: "nina", houseTemplate: "nina" }).map((t) => t.name)).toContain(
      "check_trend_report",
    );
    expect(BOT_CRAFT_QA_TOOLS.length).toBe(6);

    f = await setup();
    await f.db.update(schema.agents).set({ houseTemplate: "social-media" }).where(eq(schema.agents.id, f.agent.id));
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "faz um carrossel",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };
    const gw = createToolGateway({ sources: [createBotCraftToolSource()] });
    const res = await gw.invoke(ctx, {
      toolUseId: "tu_qa_1",
      name: "check_social_piece",
      input: { platform: "x", caption: "Lançamos o novo painel em tempo real. Veja agora." },
    });
    expect(res.type).toBe("result");
    if (res.type === "result") expect(res.output.content).toContain("PASS");
  });

  test("build-house-craft upgrades all default bots idempotently and seals directly into DOUGCRAFT2", () => {
    const once = upgradeHouseBundle(TEST_DOUG_TEAM_TEXTS);
    const twice = upgradeHouseBundle(once);
    expect(twice.agents["social-media"]).toBe(once.agents["social-media"]);
    expect(once.agents["social-media"]).toContain("check_social_piece");
    expect(once.agents.rosa).toContain("check_design_piece");
    expect(once.agents.junin).toContain("check_engineering_delivery");
    expect(once.agents.mark).toContain("check_ad_campaign");

    const dir = mkdtempSync(join(tmpdir(), "doug-house-craft-"));
    try {
      const inJson = join(dir, "texts.json");
      const outEnc = join(dir, "texts.enc");
      const key = "f".repeat(64);
      writeFileSync(inJson, JSON.stringify(TEST_DOUG_TEAM_TEXTS));
      const res = compileAndSealHouseCraft({ input: inJson, out: outEnc, key, binding: "installation:prod-1" });
      expect(res.missing).toEqual([]);
      expect(res.agents).toBeGreaterThanOrEqual(19);
      const bytes = readFileSync(outEnc);
      expect(sealedBundleVersion(bytes)).toBe(2);
      const opened = openHouseBundle(bytes, key, { binding: "installation:prod-1" });
      expect(opened.agents["social-media"]).toContain("check_social_piece");
      expect(opened.agents.rosa).toContain("check_design_piece");
      expect(opened.agents.junin).toContain("check_engineering_delivery");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
