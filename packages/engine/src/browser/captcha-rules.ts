import type { CaptchaKind } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, gte, schema, sql } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { ValidationError } from "../errors";
import { can, requirePermission } from "../organizations";
import { cleanBrowserDomains } from "./settings";

/**
 * When an agent may have a site's check (CAPTCHA) solved by the server's provider, and what it may spend
 * (docs/adr/doug-0221-captcha-on-chosen-sites.md). Off until an owner or administrator turns it on, only on the sites
 * they list, and never where a person signs in, signs up, types a code or pays, nor at a bank or a government. Anything
 * this can't tell is a person's: the agent hands the page over with `browser_ask_person`.
 */
const { captchaTries, organizationSettings } = schema;

const KINDS: ReadonlySet<string> = new Set<CaptchaKind>(["turnstile", "recaptcha_v2"]);

/** The month's limit a workspace starts with, and the most it may choose. */
export const CAPTCHA_MONTH_NANO_USD = 2_000_000_000;
export const CAPTCHA_MONTH_MAX_NANO_USD = 20_000_000_000;

export interface CaptchaRules {
  on: boolean;
  /** `example.com` (and its `www.`) or `*.example.com`. Empty: no site. */
  sites: string[];
  monthNanoUsd: number;
}

export interface CaptchaRulesView extends CaptchaRules {
  spentNanoUsd: number;
  canEdit: boolean;
}

async function rulesOf(db: Executor, orgId: string): Promise<CaptchaRules> {
  const [row] = await db
    .select({
      on: organizationSettings.captchaSolving,
      sites: organizationSettings.captchaSites,
      monthNanoUsd: organizationSettings.captchaMonthNanoUsd,
    })
    .from(organizationSettings)
    .where(eq(organizationSettings.orgId, orgId));
  return row ?? { on: false, sites: [], monthNanoUsd: CAPTCHA_MONTH_NANO_USD };
}

/** The workspace's rules and money take turns, till the transaction ends. */
const lockOrg = (tx: Executor, orgId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`captcha:${orgId}`}))`);

async function spentThisMonth(db: Executor, orgId: string, now: Date): Promise<number> {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${captchaTries.costNanoUsd}), 0)` })
    .from(captchaTries)
    .where(and(eq(captchaTries.orgId, orgId), gte(captchaTries.createdAt, from)));
  return Number(row?.total ?? 0);
}

export async function getCaptchaRules(db: Database, actorId: string, orgId: string): Promise<CaptchaRulesView> {
  const membership = await requirePermission(db, actorId, orgId, "configure");
  return {
    ...(await rulesOf(db, orgId)),
    spentNanoUsd: await spentThisMonth(db, orgId, new Date()),
    canEdit: can(membership, "administrator"),
  };
}

/** `*.com.br` and the like would list everyone's sites, not one's own. */
const EVERYONES = /^\*\.(com|net|org|co|ind|blog|app|gov|edu|ac)\.[a-z]{2}$/;

function cleanSites(sites: string[]): string[] {
  const clean = cleanBrowserDomains(sites);
  const wide = clean.find((site) => EVERYONES.test(site));
  if (wide) throw new ValidationError(`Too wide, name the site: ${wide}`);
  const persons = clean.find((site) => captchaPersonsHost(site.replace(/^\*\./, "")));
  if (persons) throw new ValidationError(`A bank's or a government's site is always a person's: ${persons}`);
  return clean;
}

/**
 * Changes the rules. Owners and administrators: they move every agent of the workspace. A site joins the list only
 * with the person's word, in `authorizedSites`, that it is theirs or allowed the automation.
 */
export async function setCaptchaRules(
  db: Database,
  actorId: string,
  orgId: string,
  input: Partial<CaptchaRules> & { authorizedSites?: string[] },
): Promise<CaptchaRulesView> {
  await requirePermission(db, actorId, orgId, "administrator");
  const change: { captchaSolving?: boolean; captchaSites?: string[]; captchaMonthNanoUsd?: number } = {};
  if (input.on !== undefined) change.captchaSolving = input.on;
  if (input.sites !== undefined) change.captchaSites = cleanSites(input.sites);
  if (input.monthNanoUsd !== undefined) {
    const limit = input.monthNanoUsd;
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > CAPTCHA_MONTH_MAX_NANO_USD) {
      throw new ValidationError(`monthNanoUsd must be whole, between 0 and ${CAPTCHA_MONTH_MAX_NANO_USD}`);
    }
    change.captchaMonthNanoUsd = limit;
  }
  if (Object.keys(change).length > 0) {
    const authorized = new Set(cleanBrowserDomains(input.authorizedSites ?? []));
    await db.transaction(async (tx) => {
      await lockOrg(tx, orgId);
      const before = new Set((await rulesOf(tx, orgId)).sites);
      const added = (change.captchaSites ?? []).filter((site) => !before.has(site));
      const unsaid = added.find((site) => !authorized.has(site));
      if (unsaid) {
        throw new ValidationError(
          `Say the site is yours or allowed the automation: ${unsaid}`,
          "captcha.site_not_authorized",
        );
      }
      await tx
        .insert(organizationSettings)
        .values({ orgId, ...change })
        .onConflictDoUpdate({ target: organizationSettings.orgId, set: { ...change, updatedAt: new Date() } });
      await recordAudit(tx, {
        orgId,
        ...actingFor(actorId),
        action: "organization.captcha_rules",
        target: { type: "organization", id: orgId },
        details: { ...(await rulesOf(tx, orgId)), ...(added.length > 0 ? { authorizedSites: added } : {}) },
      });
    });
  }
  return getCaptchaRules(db, actorId, orgId);
}

/** One field of the form the check guards, as the page declares it. */
export interface CaptchaField {
  type: string;
  name?: string;
  autocomplete?: string;
  label?: string;
}

export interface CaptchaRequest {
  kind: string;
  /** The page's address. Only its site is ever stored. */
  url: string;
  /** Every field of the form, or null when the form couldn't be read. */
  fields: CaptchaField[] | null;
  /** The words of the form's buttons. */
  buttons: string[];
}

export type CaptchaRefusal = "off" | "kind" | "site" | "person" | "used" | "month";

/** Governments and Brazil's banks (`.b.br` is theirs alone), whatever the workspace listed. */
export const captchaPersonsHost = (host: string) =>
  /(^|\.)(gov|mil|jus|leg|b)\.br$|(^|\.)(gov|mil)(\.[a-z]{2})?$|(^|\.)bank$/.test(host) ||
  /(^|[.-])(banco|bank|caixa|itau|bradesco|santander|dataprev|serpro|inss)([.-]|$)/.test(host);

const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const PERSONS_WORDS =
  /\b(log ?in|log ?on|sign ?in|sign ?up|register|registration|create (an |your )?account|entrar|acessar|acesso|cadastr\w*|criar conta|registr\w*|iniciar sesion|crear cuenta|password|senha|contrasena|passcode|otp|2fa|mfa|token|codigo|(verification|security|access) code|card number|cartao|tarjeta|cvv|cvc|checkout|pagar|pagamento|pago|payment|pay|comprar|compra|buy|purchase|place (your )?order|finalizar pedido|subscribe now|assinar plano)\b/;

/** Whether the page is one a person does by hand: they sign in, sign up, type a code or pay there. */
function isPersons(url: URL, request: CaptchaRequest): boolean {
  if (captchaPersonsHost(url.hostname) || !request.fields) return true;
  if (PERSONS_WORDS.test(plain(url.pathname))) return true;
  if (request.buttons.some((button) => PERSONS_WORDS.test(plain(button)))) return true;
  return request.fields.some(
    (field) =>
      field.type.toLowerCase() === "password" ||
      /\b(cc-[a-z-]+|one-time-code|(current|new)-password|username|webauthn)\b/i.test(field.autocomplete ?? "") ||
      PERSONS_WORDS.test(plain(`${field.name ?? ""} ${field.label ?? ""}`)),
  );
}

/** Whether a site is on the list: itself, its `www.`, or anything under a `*.` one. */
function listed(host: string, sites: string[]): boolean {
  return sites.some((site) =>
    site.startsWith("*.")
      ? host === site.slice(2) || host.endsWith(site.slice(1))
      : host === site || host === `www.${site}`,
  );
}

function pageOf(address: string): URL | null {
  try {
    const url = new URL(address);
    return url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
  } catch {
    return null;
  }
}

/** Why the page itself is a person's, or null. Pure: what the run used and the month's money are `holdCaptchaTry`'s. */
export function captchaRefusal(rules: CaptchaRules, request: CaptchaRequest): CaptchaRefusal | null {
  if (!rules.on) return "off";
  if (!KINDS.has(request.kind)) return "kind";
  const url = pageOf(request.url);
  if (!url || !listed(url.hostname, rules.sites)) return "site";
  return isPersons(url, request) ? "person" : null;
}

/**
 * Holds a try's price before the provider is asked: nothing may be sent without the id this gives. One per run, for
 * good. The workspace's tries take turns here, so two at once never spend the same money.
 */
export async function holdCaptchaTry(
  db: Database,
  input: CaptchaRequest & { orgId: string; agentId: string; runId: string; maxCostNanoUsd: number; now?: Date },
): Promise<{ id: string } | { refused: CaptchaRefusal }> {
  const { orgId, agentId, runId, maxCostNanoUsd } = input;
  if (!Number.isSafeInteger(maxCostNanoUsd) || maxCostNanoUsd <= 0) throw new ValidationError("A try needs its price");
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    await lockOrg(tx, orgId);
    const rules = await rulesOf(tx, orgId);
    const refused = captchaRefusal(rules, input);
    if (refused) return { refused };
    const [used] = await tx
      .select({ id: captchaTries.id })
      .from(captchaTries)
      .where(and(eq(captchaTries.orgId, orgId), eq(captchaTries.runId, runId)));
    if (used) return { refused: "used" };
    if ((await spentThisMonth(tx, orgId, now)) + maxCostNanoUsd > rules.monthNanoUsd) return { refused: "month" };
    const [row] = await tx
      .insert(captchaTries)
      .values({
        orgId,
        agentId,
        runId,
        kind: input.kind as CaptchaKind,
        site: new URL(input.url).hostname,
        costNanoUsd: maxCostNanoUsd,
        createdAt: now,
      })
      .returning({ id: captchaTries.id });
    if (!row) throw new Error("The try could not be held");
    return { id: row.id };
  });
}

/**
 * Ends a try once with what it cost. `unknown` (sent, and no answer says whether it was charged) keeps the whole price.
 * False when it had ended already.
 */
export async function endCaptchaTry(
  db: Database,
  orgId: string,
  id: string,
  end: { status: "solved" | "failed" | "canceled"; costNanoUsd: number } | { status: "unknown" },
): Promise<boolean> {
  if (end.status !== "unknown" && (!Number.isSafeInteger(end.costNanoUsd) || end.costNanoUsd < 0)) {
    throw new ValidationError("costNanoUsd must be whole and not negative");
  }
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(captchaTries)
      .set({
        status: end.status,
        endedAt: new Date(),
        ...(end.status === "unknown" ? {} : { costNanoUsd: end.costNanoUsd }),
      })
      .where(and(eq(captchaTries.id, id), eq(captchaTries.orgId, orgId), eq(captchaTries.status, "held")))
      .returning();
    if (!row) return false;
    await recordAudit(tx, {
      orgId,
      actor: { type: "agent", id: row.agentId },
      action: "captcha.try_ended",
      target: { type: "captcha_try", id: row.id },
      details: { site: row.site, kind: row.kind, status: row.status, costNanoUsd: row.costNanoUsd },
      runId: row.runId,
    });
    return true;
  });
}
