import { getAgentCached } from "../agents";
import { isT3CoderAgent } from "../t3-code";
import type { ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { type AdsCheckInput, checkAdCampaign } from "./ads-check";
import { checkEngineeringDelivery, type EngineeringCheckInput } from "./engineering-check";
import { checkFinancialDoc, type FinancialDocInput } from "./finance-check";
import { checkSeoPage, type SeoCheckInput } from "./seo-check";
import { type CraftFinding, checkSocialPiece, type SocialCheckInput } from "./social-check";
import { checkTrendReport, type TrendReportInput } from "./trend-check";

export * from "./ads-check";
export * from "./engineering-check";
export * from "./finance-check";
export * from "./seo-check";
export * from "./social-check";
export * from "./trend-check";

/**
 * Deterministic Craft QA Gates for all default specialist bots
 * (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 * each specialist gets its own zero-scope, fast, deterministic pre-delivery checker so quality bars (platform limits,
 * unit economics math, ad policy compliance, secret/security/test verification, invoice cent-exact math & CPF/CNPJ,
 * technical SEO/GEO, and trend source verification) are enforced in code instead of relying on prompt memory alone.
 */

export const CHECK_SOCIAL_PIECE_TOOL = "check_social_piece";
export const CHECK_AD_CAMPAIGN_TOOL = "check_ad_campaign";
export const CHECK_ENGINEERING_DELIVERY_TOOL = "check_engineering_delivery";
export const CHECK_FINANCIAL_DOC_TOOL = "check_financial_doc";
export const CHECK_SEO_PAGE_TOOL = "check_seo_page";
export const CHECK_TREND_REPORT_TOOL = "check_trend_report";

export const BOT_CRAFT_QA_TOOLS = [
  CHECK_SOCIAL_PIECE_TOOL,
  CHECK_AD_CAMPAIGN_TOOL,
  CHECK_ENGINEERING_DELIVERY_TOOL,
  CHECK_FINANCIAL_DOC_TOOL,
  CHECK_SEO_PAGE_TOOL,
  CHECK_TREND_REPORT_TOOL,
] as const;

const TRAFFIC_HANDLES = new Set([
  "mark",
  "analista-resultado",
  "copywriter",
  "diretor-criativo",
  "estrategista-midia",
  "financeiro-trafego",
  "humanizador",
  "operador",
  "pesquisador-growth",
  "revisor-politica",
]);

function formatReport(
  title: string,
  result: { pass: boolean; score: number; fixes: CraftFinding[]; looks: CraftFinding[] },
  extra: Record<string, unknown>,
): ToolOutput {
  const lines = [
    `${title}: ${result.pass ? "PASS" : "FAIL (fix required before delivery)"} · score ${result.score}/100`,
  ];
  if (result.fixes.length > 0) {
    lines.push("Fixes (must resolve):");
    for (const f of result.fixes) lines.push(`- [${f.code}] ${f.message}`);
  }
  if (result.looks.length > 0) {
    lines.push("Looks (worth tightening):");
    for (const l of result.looks) lines.push(`- [${l.code}] ${l.message}`);
  }
  if (result.fixes.length === 0 && result.looks.length === 0) {
    lines.push("No issues found — ready to deliver.");
  }
  return {
    content: `${lines.join("\n")}\n\nDetails: ${JSON.stringify(extra)}`,
    data: { pass: result.pass, score: result.score, ...extra },
  };
}

const socialTool: ToolDefinition = {
  name: CHECK_SOCIAL_PIECE_TOOL,
  description:
    "Deterministic pre-delivery QA gate for social media posts, carousels, Reels captions, and weekly schedules. Checks platform character limits, above-the-fold hook cutoffs, carousel slide word density, AI clichés, hashtag hygiene, cross-brand isolation, and 48h schedule gaps. Run before presenting final copy or scheduling.",
  scope: "",
  inputSchema: {
    type: "object",
    properties: {
      platform: {
        type: "string",
        enum: ["instagram", "instagram_carousel", "instagram_reel", "linkedin", "tiktok", "x", "threads"],
      },
      caption: { type: "string", maxLength: 10_000 },
      slides: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          properties: {
            headline: { type: "string", maxLength: 500 },
            body: { type: "string", maxLength: 2000 },
            art: { type: "string", maxLength: 1000 },
          },
          additionalProperties: false,
        },
      },
      hashtags: { type: "array", maxItems: 40, items: { type: "string", maxLength: 100 } },
      brand: { type: "string", maxLength: 120 },
      other_brands: { type: "array", maxItems: 30, items: { type: "string", maxLength: 120 } },
      cta: { type: "string", maxLength: 300 },
      scheduled_iso: { type: "array", maxItems: 60, items: { type: "string", maxLength: 60 } },
    },
    required: ["platform"],
    additionalProperties: false,
  },
  async execute(input) {
    const res = checkSocialPiece(input as unknown as SocialCheckInput);
    return formatReport("Social piece QA", res, res.metrics);
  },
};

const adsTool: ToolDefinition = {
  name: CHECK_AD_CAMPAIGN_TOOL,
  description:
    "Deterministic pre-launch QA gate for paid media campaigns and reports. Verifies ROAS/CPA/CTR/CPC/budget-cap math, Meta/Google/TikTok copy limits, ad policy compliance (personal attributes & prohibited guarantees), 3-concept diversification, and UTM tracking params.",
  scope: "",
  inputSchema: {
    type: "object",
    properties: {
      platform: { type: "string", enum: ["meta", "google_search", "tiktok"] },
      creatives: {
        type: "array",
        maxItems: 25,
        items: {
          type: "object",
          properties: {
            concept: { type: "string", maxLength: 120 },
            primary_text: { type: "string", maxLength: 5000 },
            headline: { type: "string", maxLength: 300 },
            description: { type: "string", maxLength: 500 },
            destination_url: { type: "string", maxLength: 2000 },
          },
          additionalProperties: false,
        },
      },
      daily_budget: { type: "number" },
      days: { type: "number", minimum: 1, maximum: 365 },
      monthly_cap: { type: "number" },
      spend: { type: "number" },
      revenue: { type: "number" },
      conversions: { type: "number" },
      clicks: { type: "number" },
      impressions: { type: "number" },
      gross_margin_pct: { type: "number", minimum: 1, maximum: 100 },
      claimed_roas: { type: "number" },
      claimed_cpa: { type: "number" },
      claimed_ctr_pct: { type: "number" },
      claimed_cpc: { type: "number" },
    },
    required: ["platform"],
    additionalProperties: false,
  },
  async execute(input) {
    const res = checkAdCampaign(input as unknown as AdsCheckInput);
    return formatReport("Paid ads QA", res, res.calculated);
  },
};

const engineeringTool: ToolDefinition = {
  name: CHECK_ENGINEERING_DELIVERY_TOOL,
  description:
    "Deterministic pre-delivery QA gate for code changes, PRs, and deploys. Scans added lines for leaked secrets, security anti-patterns (SQL interpolation, eval, TLS bypass), leftover debug logs, passing test/build command evidence, and non-technical summary clarity.",
  scope: "",
  inputSchema: {
    type: "object",
    properties: {
      diff_or_code: { type: "string", maxLength: 120_000 },
      changed_files: { type: "array", maxItems: 200, items: { type: "string", maxLength: 300 } },
      checks_run: {
        type: "array",
        maxItems: 30,
        items: {
          type: "object",
          properties: {
            command: { type: "string", maxLength: 400 },
            exit_code: { type: "integer" },
            summary: { type: "string", maxLength: 400 },
          },
          required: ["command", "exit_code"],
          additionalProperties: false,
        },
      },
      plain_summary: { type: "string", maxLength: 2000 },
      docs_only: { type: "boolean" },
    },
    additionalProperties: false,
  },
  async execute(input) {
    const res = checkEngineeringDelivery(input as unknown as EngineeringCheckInput);
    return formatReport("Engineering delivery QA", res, res.metrics);
  },
};

const financeTool: ToolDefinition = {
  name: CHECK_FINANCIAL_DOC_TOOL,
  description:
    "Deterministic financial QA gate for invoices, quotes, dunning reminders, and sales reports. Verifies exact integer-cent line-item totals, Brazilian CPF/CNPJ mod-11 check digits, paused-client billing guard, due date validity, and payment details.",
  scope: "",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["invoice", "dunning", "quote", "report"] },
      client_status: { type: "string", enum: ["active", "paused", "canceled"] },
      currency: { type: "string", maxLength: 10 },
      items: {
        type: "array",
        maxItems: 100,
        items: {
          type: "object",
          properties: {
            description: { type: "string", maxLength: 300 },
            quantity: { type: "number" },
            unit_price: { type: "number" },
          },
          required: ["description", "quantity", "unit_price"],
          additionalProperties: false,
        },
      },
      discount: { type: "number" },
      tax: { type: "number" },
      claimed_subtotal: { type: "number" },
      claimed_total: { type: "number" },
      due_date: { type: "string", maxLength: 20 },
      today_iso: { type: "string", maxLength: 30 },
      tax_id: { type: "string", maxLength: 30 },
      payment_method: { type: "string", maxLength: 300 },
    },
    required: ["kind"],
    additionalProperties: false,
  },
  async execute(input) {
    const res = checkFinancialDoc(input as unknown as FinancialDocInput);
    return formatReport("Financial document QA", res, res.computed);
  },
};

const seoTool: ToolDefinition = {
  name: CHECK_SEO_PAGE_TOOL,
  description:
    "Deterministic Technical SEO & GEO (AI Search) audit tool. Parses HTML to validate <title>, meta description, single H1 & heading hierarchy, canonical URL, noindex traps, Open Graph tags, Schema.org JSON-LD validity, image alt coverage, and content depth.",
  scope: "",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", maxLength: 2000 },
      html: { type: "string", maxLength: 250_000 },
    },
    required: ["html"],
    additionalProperties: false,
  },
  async execute(input) {
    const res = checkSeoPage(input as unknown as SeoCheckInput);
    return formatReport("SEO & GEO page audit", res, res.metrics);
  },
};

const trendTool: ToolDefinition = {
  name: CHECK_TREND_REPORT_TOOL,
  description:
    "Deterministic Trend Intelligence QA gate. Verifies every trend has real https:// source URLs, falls inside the recency window, has zero uncited statistics or duplicates, and includes a concrete brand content angle.",
  scope: "",
  inputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          properties: {
            topic: { type: "string", maxLength: 200 },
            why_trending: { type: "string", maxLength: 800 },
            sources: { type: "array", maxItems: 10, items: { type: "string", maxLength: 2000 } },
            published_date: { type: "string", maxLength: 30 },
            content_angle: { type: "string", maxLength: 500 },
          },
          required: ["topic", "why_trending", "sources"],
          additionalProperties: false,
        },
      },
      window_days: { type: "integer", minimum: 1, maximum: 365 },
      today_iso: { type: "string", maxLength: 30 },
    },
    required: ["items"],
    additionalProperties: false,
  },
  async execute(input) {
    const res = checkTrendReport(input as unknown as TrendReportInput);
    return formatReport("Trend report QA", res, res.metrics);
  },
};

/** Selects which deterministic QA tools match a specialist agent so every bot gets only its domain tools. */
export function craftToolsForAgent(agent: {
  handle: string;
  role?: string | null;
  houseTemplate?: string | null;
}): ToolDefinition[] {
  const key = (agent.houseTemplate || agent.handle || "").trim().toLowerCase();
  const role = (agent.role ?? "").toLowerCase();
  const out: ToolDefinition[] = [];
  const add = (t: ToolDefinition) => {
    if (!out.includes(t)) out.push(t);
  };

  if (key === "social-media" || key === "chess" || /social\s*media|conte[úu]do|marketing|copy/i.test(role)) {
    add(socialTool);
  }
  if (TRAFFIC_HANDLES.has(key) || /tr[áa]fego|m[íi]dia paga|ads|performance/i.test(role)) {
    add(adsTool);
  }
  if (isT3CoderAgent(agent)) {
    add(engineeringTool);
  }
  if (key === "kiara" || key === "financeiro-trafego" || /financ|fatur|invoice|cobran[çc]/i.test(role)) {
    add(financeTool);
  }
  if (key === "joao" || key === "chess" || /\bseo\b|\bgeo\b|org[âa]nic/i.test(role)) {
    add(seoTool);
  }
  if (
    key === "nina" ||
    key === "pesquisador-growth" ||
    key === "chess" ||
    key === "social-media" ||
    /tend[êe]nci|pesquis|radar|growth/i.test(role)
  ) {
    add(trendTool);
  }
  return out;
}

/** Role-scoped deterministic QA gate tools for all default specialist bots. */
export function createBotCraftToolSource(): ToolSource {
  return {
    name: "bot-craft-qa",
    async tools(ctx) {
      if (!ctx.agentId) return [];
      const agent = await getAgentCached(ctx.db, ctx.orgId, ctx.agentId);
      if (!agent) return [];
      return craftToolsForAgent(agent);
    },
  };
}
