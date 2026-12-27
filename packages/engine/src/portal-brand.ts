import { type Database, eq, schema, sql } from "@dougbot/db";
import { caches } from "./cache";
import { readIcon } from "./connectors/server-icon";
import { ValidationError } from "./errors";

const { organizationSettings } = schema;
type Brand = NonNullable<typeof organizationSettings.$inferSelect.portalBrand>;
const blank: Brand = { name: null, logo: null, primary: null, accent: null, domain: null };

export const portalDomainCacheKey = (orgId: string) => `${orgId}:portal-domain`;

/** The installation validates every pair at boot. Never expose the list of other workspaces' hosts. */
function domainsFor(orgId: string, allowed?: string) {
  return (allowed?.split(",") ?? []).flatMap((entry) => {
    const [id, host] = entry.trim().split("=");
    return host && id?.toLowerCase() === orgId.toLowerCase() ? [host] : [];
  });
}

/** Check again when producing a link, so removing a host from the installation takes effect on existing links too. */
export async function portalPublicUrl(db: Database, orgId: string, fallback: string, allowed?: string) {
  const domains = domainsFor(orgId, allowed);
  if (!domains.length) return fallback;
  const saved = (await caches.orgs.getOrLoad(portalDomainCacheKey(orgId), async () => {
    const [row] = await db
      .select({ host: sql<string | null>`${organizationSettings.portalBrand} ->> 'domain'` })
      .from(organizationSettings)
      .where(eq(organizationSettings.orgId, orgId));
    return row?.host ?? null;
  })) as string | null;
  const host = domains.find((domain) => domain === saved);
  return host ? `https://${host}` : fallback;
}

export async function portalBrandSettings(db: Database, orgId: string, allowed?: string) {
  const [row] = await db
    .select({ brand: organizationSettings.portalBrand })
    .from(organizationSettings)
    .where(eq(organizationSettings.orgId, orgId));
  const brand = row?.brand ?? blank;
  const domains = domainsFor(orgId, allowed);
  return { domains, brand: { ...brand, domain: domains.find((host) => host === brand.domain) ?? null } };
}

/** A small raster, served inline. No remote image can observe a visit to a client's private link. */
function agencyLogo(value: string) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  const icon = match?.[2] && readIcon(Buffer.from(match[2], "base64"), match[1]);
  if (!icon) throw new ValidationError("Invalid portal logo", "portal.invalid_logo");
  return `data:${icon.type};base64,${Buffer.from(icon.body).toString("base64")}`;
}

export async function savePortalBrand(db: Database, orgId: string, input: Brand, allowed?: string) {
  if (input.domain !== null && !domainsFor(orgId, allowed).includes(input.domain)) {
    throw new ValidationError("Unknown portal domain", "portal.invalid_domain");
  }
  const portalBrand = { ...input, logo: input.logo === null ? null : agencyLogo(input.logo) };
  await db
    .insert(organizationSettings)
    .values({ orgId, portalBrand })
    .onConflictDoUpdate({
      target: organizationSettings.orgId,
      set: { portalBrand, updatedAt: new Date() },
    });
  caches.orgs.delete(portalDomainCacheKey(orgId));
}
