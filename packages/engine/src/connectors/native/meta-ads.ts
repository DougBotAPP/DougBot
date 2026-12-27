import type { ConnectionSecret } from "../connections";
import { graphAnswer, graphFetch } from "./meta";
import { json, type NativeCall, NativeError, type NativeService, type NativeTool, pageSize, str } from "./types";

/**
 * Meta Ads (ADR 0170): the ad accounts a business shares with this server's Meta app through Facebook Login for
 * Business (a configuration, `CONNECTOR_META_ADS_CONFIG_ID`), whose system-user token doesn't expire. Nothing spends
 * without a person: campaigns, ad sets and ads are always created paused, `update` never touches status or budget,
 * and `activate` and `set_budget` ask every time.
 */

export const MARKETING_API_VERSION = "v27.0";
const API = `https://graph.facebook.com/${MARKETING_API_VERSION}`;
/** Meta asks apps to say who calls; ours is the product, not a person. */
const USER_AGENT = "dougbot-agent";
const CAMPAIGN_FIELDS = "id,name,objective,status,effective_status,daily_budget,lifetime_budget,created_time";
const AD_SET_FIELDS =
  "id,name,campaign_id,status,effective_status,daily_budget,lifetime_budget,optimization_goal,billing_event";
const AD_FIELDS = "id,name,adset_id,campaign_id,status,effective_status,creative{id,name}";
/** What `update` may change: never status or money. */
const UPDATABLE = new Set([
  "name",
  "targeting",
  "creative",
  "optimization_goal",
  "bid_strategy",
  "end_time",
  "start_time",
]);

const tokenOf = (secret: ConnectionSecret) => {
  if (!secret.accessToken)
    throw new NativeError("connector.needs_reconnect", "The Meta sign-in is missing: reconnect it.");
  return secret.accessToken;
};

async function adsCall<T>(
  call: Pick<NativeCall, "http" | "secret">,
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Record<string, unknown> = {},
  writes = false,
): Promise<T> {
  const flat = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    flat.set(k, typeof v === "string" ? v : JSON.stringify(v));
  }
  const res = await graphFetch(
    call.http,
    `${API}${path}${method === "GET" && flat.size ? `?${flat}` : ""}`,
    {
      method,
      headers: {
        authorization: `Bearer ${tokenOf(call.secret)}`,
        "user-agent": USER_AGENT,
        ...(method === "GET" ? {} : { "content-type": "application/x-www-form-urlencoded" }),
      },
      ...(method === "GET" ? {} : { body: flat }),
    },
    "Meta",
    writes,
  );
  return graphAnswer<T>(res, "Meta", writes);
}

/** `act_123` from `123` or `act_123`. */
const account = (v: unknown) => {
  const raw = str(v).trim();
  if (!/^(act_)?\d{1,30}$/.test(raw))
    throw new NativeError("connector.refused", "Give the ad account as act_<number> (list_ad_accounts).");
  return raw.startsWith("act_") ? raw : `act_${raw}`;
};
const objectId = (v: unknown) => {
  const raw = str(v).trim();
  if (!/^\d{1,30}$/.test(raw)) throw new NativeError("connector.refused", "Give the id as Meta shows it (digits).");
  return raw;
};

const accountInput = { type: "string", description: "act_<id> (list_ad_accounts)." } as const;
const idInput = {
  type: "string",
  pattern: "^[0-9]{1,30}$",
  description: "Object id.",
} as const;
const limitInput = { type: "integer", minimum: 1, maximum: 50, description: "Max items (default 10)." } as const;
const nameInput = { type: "string", minLength: 1, maxLength: 400 } as const;
const moneyInput = {
  type: "integer",
  minimum: 100,
  description: "Cents (5000 = 50.00).",
} as const;

const list = (path: string, fields: string) => async (input: Record<string, unknown>, call: NativeCall) => {
  const page = await adsCall<{ data?: unknown[] }>(call, "GET", path, { fields, limit: String(pageSize(input.limit)) });
  return json(page.data ?? []);
};

const created = (what: string, answer: { id?: string }) => ({
  content: `Created the ${what} ${answer.id ?? ""}, paused: nothing spends until a person approves activate.`.replace(
    "  ",
    " ",
  ),
  data: { id: answer.id ?? null },
});

const tools: Record<string, NativeTool> = {
  list_ad_accounts: {
    description: "List accessible ad accounts (id, name, status, currency, spend).",
    input: { properties: { limit: limitInput } },
    run: list("/me/adaccounts", "id,name,account_status,currency,amount_spent,timezone_name"),
  },
  list_campaigns: {
    description: "List campaigns for an ad account.",
    input: { properties: { account: accountInput, limit: limitInput }, required: ["account"] },
    run: (input, call) => list(`/${account(input.account)}/campaigns`, CAMPAIGN_FIELDS)(input, call),
  },
  list_ad_sets: {
    description: "List ad sets for an account or campaign_id.",
    input: {
      properties: { account: accountInput, campaign_id: idInput, limit: limitInput },
      required: ["account"],
    },
    run: (input, call) =>
      list(
        input.campaign_id ? `/${objectId(input.campaign_id)}/adsets` : `/${account(input.account)}/adsets`,
        AD_SET_FIELDS,
      )(input, call),
  },
  list_ads: {
    description: "List ads for an account or adset_id.",
    input: { properties: { account: accountInput, adset_id: idInput, limit: limitInput }, required: ["account"] },
    run: (input, call) =>
      list(input.adset_id ? `/${objectId(input.adset_id)}/ads` : `/${account(input.account)}/ads`, AD_FIELDS)(
        input,
        call,
      ),
  },
  get_insights: {
    description: "Fetch spend, impressions, reach, clicks, CTR, CPC, and actions.",
    input: {
      properties: {
        id: { type: "string", description: "act_<id> or object id." },
        date_preset: {
          type: "string",
          enum: ["today", "yesterday", "last_7d", "last_30d", "this_month", "last_month", "maximum"],
        },
        level: { type: "string", enum: ["account", "campaign", "adset", "ad"], description: "Breakdown level." },
      },
      required: ["id"],
    },
    async run(input, call) {
      const id = str(input.id).startsWith("act_") ? account(input.id) : objectId(input.id);
      const page = await adsCall<{ data?: unknown[] }>(call, "GET", `/${id}/insights`, {
        fields:
          "spend,impressions,reach,clicks,ctr,cpc,cpm,actions,campaign_name,adset_name,ad_name,date_start,date_stop",
        date_preset: str(input.date_preset) || "last_7d",
        ...(str(input.level) ? { level: str(input.level) } : {}),
        limit: "50",
      });
      return json(page.data ?? []);
    },
  },
  create_campaign: {
    description:
      "Create a paused campaign. Set special_ad_categories only for credit, employment, housing, or politics.",
    input: {
      properties: {
        account: accountInput,
        name: nameInput,
        objective: {
          type: "string",
          enum: [
            "OUTCOME_AWARENESS",
            "OUTCOME_TRAFFIC",
            "OUTCOME_ENGAGEMENT",
            "OUTCOME_LEADS",
            "OUTCOME_APP_PROMOTION",
            "OUTCOME_SALES",
          ],
        },
        special_ad_categories: {
          type: "array",
          items: { type: "string", enum: ["CREDIT", "EMPLOYMENT", "HOUSING", "ISSUES_ELECTIONS_POLITICS"] },
        },
      },
      required: ["account", "name", "objective"],
    },
    async run(input, call) {
      const answer = await adsCall<{ id?: string }>(
        call,
        "POST",
        `/${account(input.account)}/campaigns`,
        {
          name: str(input.name),
          objective: str(input.objective),
          status: "PAUSED",
          special_ad_categories: Array.isArray(input.special_ad_categories) ? input.special_ad_categories : [],
        },
        true,
      );
      return created("campaign", answer);
    },
  },
  create_ad_set: {
    description:
      'Create a paused ad set with budget (cents), goal, billing, and Meta targeting (e.g. {"geo_locations":{"countries":["BR"]},"age_min":18}).',
    input: {
      properties: {
        account: accountInput,
        campaign_id: idInput,
        name: nameInput,
        daily_budget: moneyInput,
        lifetime_budget: moneyInput,
        optimization_goal: {
          type: "string",
          description: "e.g. LINK_CLICKS, REACH, IMPRESSIONS, LEAD_GENERATION, OFFSITE_CONVERSIONS.",
        },
        billing_event: { type: "string", description: "IMPRESSIONS or LINK_CLICKS." },
        targeting: { type: "object" },
        start_time: { type: "string", description: "ISO 8601." },
        end_time: { type: "string", description: "ISO 8601 (required for lifetime_budget)." },
      },
      required: ["account", "campaign_id", "name", "optimization_goal", "billing_event", "targeting"],
    },
    async run(input, call) {
      const answer = await adsCall<{ id?: string }>(
        call,
        "POST",
        `/${account(input.account)}/adsets`,
        {
          campaign_id: objectId(input.campaign_id),
          name: str(input.name),
          status: "PAUSED",
          daily_budget: input.daily_budget,
          lifetime_budget: input.lifetime_budget,
          optimization_goal: str(input.optimization_goal),
          billing_event: str(input.billing_event),
          bid_strategy: "LOWEST_COST_WITHOUT_CAP",
          targeting: input.targeting,
          start_time: str(input.start_time) || undefined,
          end_time: str(input.end_time) || undefined,
        },
        true,
      );
      return created("ad set", answer);
    },
  },
  create_ad: {
    description: "Create a paused ad from creative_id or Meta creative object (e.g. object_story_spec).",
    input: {
      properties: {
        account: accountInput,
        adset_id: idInput,
        name: nameInput,
        creative_id: idInput,
        creative: { type: "object" },
      },
      required: ["account", "adset_id", "name"],
    },
    async run(input, call) {
      const creative = str(input.creative_id) ? { creative_id: objectId(input.creative_id) } : input.creative;
      if (!creative) return { content: "Give creative_id or creative.", isError: true };
      const answer = await adsCall<{ id?: string }>(
        call,
        "POST",
        `/${account(input.account)}/ads`,
        { adset_id: objectId(input.adset_id), name: str(input.name), status: "PAUSED", creative },
        true,
      );
      return created("ad", answer);
    },
  },
  update: {
    description: "Update name, targeting, creative, optimization_goal, bid_strategy, or dates (not status/budget).",
    input: {
      properties: { id: idInput, fields: { type: "object", description: "Fields to update." } },
      required: ["id", "fields"],
    },
    async run(input, call) {
      const fields = (input.fields && typeof input.fields === "object" ? input.fields : {}) as Record<string, unknown>;
      const refused = Object.keys(fields).filter((k) => !UPDATABLE.has(k));
      if (refused.length > 0 || Object.keys(fields).length === 0) {
        return {
          content: `Not changed: update takes ${[...UPDATABLE].join(", ")}${refused.length ? `, not ${refused.join(", ")}` : ""}. Status and budget go through pause, activate and set_budget.`,
          isError: true,
        };
      }
      await adsCall(call, "POST", `/${objectId(input.id)}`, fields, true);
      return { content: "Updated." };
    },
  },
  pause: {
    description: "Pause a campaign, ad set, or ad.",
    input: { properties: { id: idInput }, required: ["id"] },
    async run(input, call) {
      await adsCall(call, "POST", `/${objectId(input.id)}`, { status: "PAUSED" }, true);
      return { content: "Paused." };
    },
  },
  activate: {
    description: "Activate a campaign, ad set, or ad (starts spending; requires approval).",
    input: { properties: { id: idInput }, required: ["id"] },
    async run(input, call) {
      await adsCall(call, "POST", `/${objectId(input.id)}`, { status: "ACTIVE" }, true);
      return { content: "Active: it spends from now on." };
    },
  },
  set_budget: {
    description: "Set daily or lifetime budget in cents (requires approval; max 4/h per ad set).",
    input: {
      properties: { id: idInput, daily_budget: moneyInput, lifetime_budget: moneyInput },
      required: ["id"],
    },
    async run(input, call) {
      if (input.daily_budget === undefined && input.lifetime_budget === undefined) {
        return { content: "Give daily_budget or lifetime_budget.", isError: true };
      }
      await adsCall(
        call,
        "POST",
        `/${objectId(input.id)}`,
        { daily_budget: input.daily_budget, lifetime_budget: input.lifetime_budget },
        true,
      );
      return { content: "Budget set." };
    },
  },
  archive: {
    description: "Archive a campaign, ad set, or ad (keeps results).",
    input: { properties: { id: idInput }, required: ["id"] },
    async run(input, call) {
      await adsCall(call, "POST", `/${objectId(input.id)}`, { status: "ARCHIVED" }, true);
      return { content: "Archived." };
    },
  },
  delete: {
    description: "Permanently delete a campaign, ad set, or ad.",
    input: { properties: { id: idInput }, required: ["id"] },
    async run(input, call) {
      await adsCall(call, "DELETE", `/${objectId(input.id)}`, {}, true);
      return { content: "Deleted." };
    },
  },
};

export const metaAds: NativeService = {
  tools,
  async account(secret, http) {
    const me = await adsCall<{ id?: string; name?: string }>({ http, secret }, "GET", "/me", { fields: "id,name" });
    if (!me.id) throw new NativeError("connector.failed", "Meta didn't say which account signed in. Try again.");
    return { label: me.name ?? me.id, id: me.id };
  },
};
