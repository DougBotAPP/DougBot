import { randomUUID } from "node:crypto";
import { and, desc, type Executor, eq, schema } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { publishListChanged } from "../events";
import { syncAppCollections } from "./records";
import { appHtmlHash, scanApp, validateAppManifest, versionManifest } from "./scan";
import { appReleaseView, type LocalAppsDeps, requireAppPublisher } from "./service";
import { invalidateHostedApp } from "./site-auth";
import { pruneRevisions } from "./sync";
import { type AppAuthPolicy, type AppManifestV1, type AppVisibility, isValidSlug, normalizeAppSlug } from "./types";

const {
  instanceAppSlugs: slugs,
  localAppVersions: versions,
  localAppSites: sites,
  localAppReleases: releases,
} = schema;

export async function checkSlugAvailability(db: Executor, raw: string, orgId?: string, appId?: string) {
  const slug = normalizeAppSlug(raw);
  if (!isValidSlug(slug)) return { slug, available: false, reason: "invalid" as const };
  const [claim] = await db.select().from(slugs).where(eq(slugs.slug, slug));
  const available = !claim || (claim.status === "active" && claim.orgId === orgId && claim.appId === appId);
  return { slug, available, reason: available ? null : ("taken" as const) };
}
export async function reserveSlug(tx: Executor, orgId: string, appId: string, raw: string) {
  const slug = normalizeAppSlug(raw);
  if (!isValidSlug(slug)) throw new ValidationError("Invalid app slug", "local_app.slug_invalid");
  await tx.insert(slugs).values({ slug, orgId, appId }).onConflictDoNothing();
  if (!(await checkSlugAvailability(tx, slug, orgId, appId)).available)
    throw new ConflictError("App slug already taken", "local_app.slug_taken");
  return slug;
}

export interface PublishAppInput {
  slug?: string;
  rev?: number;
  /** The page the person reviewed: anything else under that revision is refused. */
  htmlSha256?: string;
  visibility?: AppVisibility;
  authPolicy?: AppAuthPolicy;
  allowAnonInbox?: boolean;
  searchable?: boolean;
  manifest?: AppManifestV1;
  acknowledgeWarnings?: boolean;
}

export async function publishAppRelease(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  input: PublishAppInput,
) {
  const result = await deps.db.transaction(async (db) => {
    const app = await requireAppPublisher({ db }, userId, orgId, appId, true);
    const [site] = await db
      .select()
      .from(sites)
      .where(and(eq(sites.orgId, orgId), eq(sites.appId, appId)));
    if (site?.suspendedAt) throw new ForbiddenError("App suspended");
    const slug = await reserveSlug(db, orgId, appId, input.slug ?? site?.slug ?? "");
    const visibility = input.visibility ?? site?.visibility ?? "private";
    const authPolicy = input.authPolicy ?? site?.authPolicy ?? "optional";
    if (
      !["private", "workspace", "invited", "public"].includes(visibility) ||
      !["required", "optional"].includes(authPolicy)
    )
      throw new ValidationError("Invalid site policy");
    const allowAnonInbox =
      visibility === "public" && authPolicy === "optional" && (input.allowAnonInbox ?? site?.allowAnonInbox ?? false);
    const searchable = visibility === "public" && (input.searchable ?? site?.searchable ?? false);
    const rev = input.rev ?? app.pinnedRev;
    const [v] = await db
      .select()
      .from(versions)
      .where(and(eq(versions.orgId, orgId), eq(versions.appId, appId), rev == null ? undefined : eq(versions.rev, rev)))
      .orderBy(desc(versions.rev))
      .limit(1);
    if (!v) throw new NotFoundError("Version not found", "local_app.version_not_found");
    const hash = appHtmlHash(v.html);
    if ((v.htmlSha256 ?? hash) !== hash || (input.htmlSha256?.toLowerCase() ?? hash) !== hash)
      throw new ConflictError("App revision HTML does not match scanned htmlSha256", "local_app.hash_mismatch");
    const base = versionManifest(v.manifest, v.uses);
    const manifest = validateAppManifest(
      input.manifest ? { ...input.manifest, uses: input.manifest.uses ?? base.uses } : base,
    );
    const scan = scanApp(v.html, manifest, visibility, new Date().toISOString());
    if (scan.blocked)
      throw new ValidationError("App failed its security scan", "local_app.scan_blocked", {
        findings: scan.findings.map((f) => f.code),
      });
    if (scan.findings.length && input.acknowledgeWarnings !== true)
      throw new ValidationError("Acknowledge scan warnings", "local_app.warnings_required", {
        findings: scan.findings.map((f) => f.code),
      });
    await syncAppCollections(db, orgId, appId, "live", manifest);
    const [last] = await db
      .select({ n: releases.n })
      .from(releases)
      .where(and(eq(releases.orgId, orgId), eq(releases.appId, appId)))
      .orderBy(desc(releases.n))
      .limit(1);
    const id = randomUUID(),
      n = (last?.n ?? 0) + 1;
    const [release] = await db
      .insert(releases)
      .values({
        orgId,
        appId,
        id,
        n,
        rev: v.rev,
        htmlSha256: scan.htmlSha256,
        manifest,
        scan,
        scannerVersion: scan.scannerVersion,
        publishedByUserId: userId,
      })
      .returning();
    if (!release) throw new ConflictError("Release not created");
    await db
      .update(versions)
      .set({ htmlSha256: scan.htmlSha256, securityReport: scan })
      .where(and(eq(versions.orgId, orgId), eq(versions.appId, appId), eq(versions.rev, v.rev)));
    const changed =
      site &&
      (site.visibility !== visibility ||
        site.authPolicy !== authPolicy ||
        site.allowAnonInbox !== allowAnonInbox ||
        site.slug !== slug);
    if (site?.slug && site.slug !== slug)
      await db
        .update(slugs)
        .set({ orgId: null, appId: null, status: "retired", retiredAt: new Date() })
        .where(and(eq(slugs.orgId, orgId), eq(slugs.appId, appId), eq(slugs.slug, site.slug)));
    const patch = {
      slug,
      visibility,
      authPolicy,
      allowAnonInbox,
      searchable,
      currentReleaseId: id,
      publishedAt: new Date(),
      updatedAt: new Date(),
      accessEpoch: (site?.accessEpoch ?? 1) + (changed ? 1 : 0),
    };
    await db
      .insert(sites)
      .values({ orgId, appId, ...patch })
      .onConflictDoUpdate({ target: [sites.orgId, sites.appId], set: patch });
    await pruneRevisions(db, orgId, appId);
    await recordAudit(db, {
      orgId,
      ...actingFor(userId),
      action: "local_app.published",
      target: { type: "local_app", id: appId },
      details: { slug, n, rev: v.rev, visibility, htmlSha256: scan.htmlSha256 },
    });
    return { release: appReleaseView(release), slug, prevSlug: site?.slug ?? null };
  });
  if (result.prevSlug && result.prevSlug !== result.slug) invalidateHostedApp(result.prevSlug);
  invalidateHostedApp(result.slug);
  await publishListChanged(deps.pubsub, orgId, "local_apps");
  return result.release;
}

export async function unpublishApp(deps: LocalAppsDeps, userId: string, orgId: string, appId: string) {
  const slug = await deps.db.transaction(async (db) => {
    await requireAppPublisher({ db }, userId, orgId, appId, true);
    const [site] = await db
      .select()
      .from(sites)
      .where(and(eq(sites.orgId, orgId), eq(sites.appId, appId)));
    if (!site?.currentReleaseId) return null;
    await db
      .update(sites)
      .set({ currentReleaseId: null, publishedAt: null, accessEpoch: site.accessEpoch + 1, updatedAt: new Date() })
      .where(and(eq(sites.orgId, orgId), eq(sites.appId, appId)));
    await recordAudit(db, {
      orgId,
      ...actingFor(userId),
      action: "local_app.unpublished",
      target: { type: "local_app", id: appId },
      details: { releaseId: site.currentReleaseId },
    });
    return site.slug;
  });
  if (slug) invalidateHostedApp(slug);
  await publishListChanged(deps.pubsub, orgId, "local_apps");
  return { unpublished: true };
}

export async function rollbackAppRelease(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  n: number,
  acknowledgeWarnings = false,
) {
  const result = await deps.db.transaction(async (db) => {
    await requireAppPublisher({ db }, userId, orgId, appId, true);
    const [site] = await db
      .select()
      .from(sites)
      .where(and(eq(sites.orgId, orgId), eq(sites.appId, appId)));
    if (!site?.currentReleaseId || site.suspendedAt) throw new ConflictError("App is not published");
    const [row] = await db
      .select({ release: releases, html: versions.html })
      .from(releases)
      .innerJoin(
        versions,
        and(eq(releases.orgId, versions.orgId), eq(releases.appId, versions.appId), eq(releases.rev, versions.rev)),
      )
      .where(and(eq(releases.orgId, orgId), eq(releases.appId, appId), eq(releases.n, n)));
    if (!row) throw new NotFoundError("Release not found");
    const release = appReleaseView(row.release);
    const scan = scanApp(row.html, release.manifest, site.visibility, new Date().toISOString());
    if (scan.blocked || scan.htmlSha256 !== release.htmlSha256)
      throw new ValidationError("Unsafe rollback", "local_app.scan_blocked");
    if (!acknowledgeWarnings && scan.findings.some((f) => !release.scan.findings.some((old) => old.code === f.code)))
      throw new ValidationError("Acknowledge new warnings", "local_app.warnings_required");
    await syncAppCollections(db, orgId, appId, "live", release.manifest, true);
    await db
      .update(sites)
      .set({
        currentReleaseId: release.id,
        publishedAt: new Date(),
        updatedAt: new Date(),
        accessEpoch: site.accessEpoch + 1,
      })
      .where(and(eq(sites.orgId, orgId), eq(sites.appId, appId)));
    await recordAudit(db, {
      orgId,
      ...actingFor(userId),
      action: "local_app.rolled_back",
      target: { type: "local_app", id: appId },
      details: { from: site.currentReleaseId, n, rev: release.rev },
    });
    return { release, slug: site.slug };
  });
  if (result.slug) invalidateHostedApp(result.slug);
  await publishListChanged(deps.pubsub, orgId, "local_apps");
  return result.release;
}
