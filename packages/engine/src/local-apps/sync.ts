import { isDeepStrictEqual } from "node:util";
import type { PubSub } from "@dougbot/adapters";
import { and, desc, type Executor, eq, schema, sql } from "@dougbot/db";
import type { ArtifactContent, ArtifactDeps } from "../artifacts";
import { ConflictError, ValidationError } from "../errors";
import { publishListChanged } from "../events";
import { syncAppCollections } from "./records";
import { appHtmlHash, validateAppManifest, versionManifest } from "./scan";
import type { AppManifestV1, AppScanReport } from "./types";
import { LOCAL_APP_HTML_MAX_BYTES, LOCAL_APP_VERSIONS, validateUses } from "./types";

const { artifacts, localApps, localAppVersions } = schema;

const USES_COMMENT_RE = /<!--\s*dougbot-uses:(\[[\s\S]*?\])\s*-->/i;
const USES_META_RE = /<meta\s+name=["']dougbot-uses["']\s+content=(["'])(.*?)\1/i;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Parses optional declared `uses` embedded in raw HTML (via comment or `<meta name="dougbot-uses">`). */
export function parseUsesFromHtml(html: string): string[] {
  const comment = USES_COMMENT_RE.exec(html);
  if (comment?.[1]) {
    try {
      return validateUses(JSON.parse(comment[1]));
    } catch {
      // ignore malformed JSON comment
    }
  }
  const meta = USES_META_RE.exec(html);
  if (meta?.[2]) {
    try {
      const decoded = meta[2].replaceAll("&quot;", '"').replaceAll("&#34;", '"');
      return validateUses(JSON.parse(decoded));
    } catch {
      return validateUses(
        meta[2]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    }
  }
  return [];
}

const marksUses = (html: string) => USES_COMMENT_RE.test(html) || USES_META_RE.test(html);

/** Extracts saveable HTML + declared `uses` from an HTML artifact or an HTML Live Block. */
export function extractArtifactPage(content: ArtifactContent): { html: string; uses: string[] } | null {
  if (content.kind === "html") {
    const html = content.html;
    if (!html.trim()) return null;
    const explicit = "uses" in content ? validateUses(content.uses) : [];
    const uses = explicit.length > 0 ? explicit : parseUsesFromHtml(html);
    return { html, uses };
  }
  if (content.kind === "block" && typeof content.html === "string" && content.html.trim().length > 0) {
    const explicit = "uses" in content ? validateUses(content.uses) : [];
    const uses = explicit.length > 0 ? explicit : parseUsesFromHtml(content.html);
    return { html: content.html, uses };
  }
  return null;
}

export interface AppSyncOptions {
  manifest?: AppManifestV1;
  securityReport?: AppScanReport;
  security_report?: AppScanReport;
}

export type DraftRevision = { appId: string; rev: number };

/** Called under the app lock. Keep the current release even after a rollback past the retention window. */
export async function pruneRevisions(tx: Executor, orgId: string, appId: string) {
  await tx.execute(sql`delete from local_app_releases r where r.org_id=${orgId} and r.app_id=${appId}
 and r.n not in (select n from local_app_releases where org_id=${orgId} and app_id=${appId} order by n desc limit 10)
 and not exists(select 1 from local_app_sites s where s.org_id=r.org_id and s.app_id=r.app_id and s.current_release_id=r.id)
 and r.rev not in (select rev from local_app_versions where org_id=${orgId} and app_id=${appId} order by rev desc limit ${LOCAL_APP_VERSIONS})`);
  await tx.execute(sql`delete from local_app_versions v where v.org_id=${orgId} and v.app_id=${appId}
 and v.rev not in (select rev from local_app_versions where org_id=${orgId} and app_id=${appId} order by rev desc limit ${LOCAL_APP_VERSIONS})
 and not exists(select 1 from local_apps a where a.org_id=v.org_id and a.id=v.app_id and a.pinned_rev=v.rev)
 and not exists(select 1 from local_app_releases r where r.org_id=v.org_id and r.app_id=v.app_id and r.rev=v.rev)`);
}

export async function syncLocalAppInTransaction(
  tx: Executor,
  orgId: string,
  artifactId: string,
  sourceVersion: number,
  content: ArtifactContent,
  options: AppSyncOptions = {},
  draft?: DraftRevision,
) {
  if (content.kind !== "html" && content.kind !== "block") return false;
  const [app] = await tx
    .select()
    .from(localApps)
    .where(and(eq(localApps.orgId, orgId), eq(localApps.artifactId, artifactId)))
    .for("update");
  if (draft && app?.id !== draft.appId) throw new ConflictError("Draft no longer linked.", "local_app.rev_conflict");
  if (!app) return false;
  if (draft) {
    // The upload can finish after a subsequent edit. Link only the current revision under the
    // app lock, without reading the whole page back or reinterpreting its capability markers.
    const [linked] = await tx
      .update(localAppVersions)
      .set({ sourceVersion })
      .where(
        and(
          eq(localAppVersions.orgId, orgId),
          eq(localAppVersions.appId, app.id),
          eq(localAppVersions.rev, draft.rev),
          eq(localAppVersions.htmlSha256, appHtmlHash(content.html ?? "")),
          sql`rev = (select max(rev) from local_app_versions where org_id=${orgId} and app_id=${app.id})`,
        ),
      )
      .returning({ rev: localAppVersions.rev });
    if (!linked) throw new ConflictError("Draft changed during upload.", "local_app.rev_conflict");
    return false;
  }
  const extracted = extractArtifactPage(content);
  if (!extracted) throw new ValidationError("A registered app requires HTML", "local_app.not_html");
  if (utf8Bytes(extracted.html) > LOCAL_APP_HTML_MAX_BYTES)
    throw new ValidationError("Page HTML is too large for a mini-app", "local_app.too_large");
  const htmlSha256 = appHtmlHash(extracted.html);
  const securityReport = options.securityReport ?? options.security_report ?? null;
  if (securityReport && securityReport.htmlSha256 !== htmlSha256) throw new ValidationError("Scan does not match HTML");
  const [latest] = await tx
    .select({
      rev: localAppVersions.rev,
      htmlSha256: localAppVersions.htmlSha256,
      sourceVersion: localAppVersions.sourceVersion,
      manifest: localAppVersions.manifest,
      uses: localAppVersions.uses,
      securityReport: localAppVersions.securityReport,
    })
    .from(localAppVersions)
    .where(and(eq(localAppVersions.orgId, orgId), eq(localAppVersions.appId, app.id)))
    .orderBy(desc(localAppVersions.rev))
    .limit(1);
  if (latest?.sourceVersion && sourceVersion < latest.sourceVersion) {
    // An app's own edits number their source ahead, so only the file itself says this version is behind.
    const [source] = await tx
      .select({ version: artifacts.currentVersion })
      .from(artifacts)
      .where(and(eq(artifacts.orgId, orgId), eq(artifacts.id, artifactId)));
    if (!source || sourceVersion < source.version) return false;
  }
  const stored = versionManifest(latest?.manifest, latest?.uses ?? []);
  const prior = { ...stored, uses: stored.uses ?? [] };
  let sameHtml = Boolean(latest?.htmlSha256 && latest.htmlSha256 === htmlSha256);
  let latestHtml: string | undefined;
  const loadLatestHtml = async () => {
    if (latestHtml !== undefined) return latestHtml;
    if (!latest) return "";
    const [row] = await tx
      .select({ html: localAppVersions.html })
      .from(localAppVersions)
      .where(
        and(
          eq(localAppVersions.orgId, orgId),
          eq(localAppVersions.appId, app.id),
          eq(localAppVersions.rev, latest.rev),
        ),
      );
    latestHtml = row?.html ?? "";
    return latestHtml;
  };
  if (latest && latest.htmlSha256 === null) {
    sameHtml = (await loadLatestHtml()) === extracted.html;
  }
  let says = ("uses" in content && !!content.uses) || marksUses(extracted.html);
  // Only inspect prior HTML for removed dougbot-uses markers when HTML actually changed and prior.uses was non-empty.
  if (!says && !sameHtml && latest && options.manifest?.uses === undefined && prior.uses.length > 0) {
    says = marksUses(await loadLatestHtml());
  }
  const manifest = validateAppManifest({
    ...(options.manifest ?? prior),
    uses: options.manifest?.uses ?? (says ? extracted.uses : prior.uses),
  });
  if (
    latest &&
    sameHtml &&
    isDeepStrictEqual(prior, manifest) &&
    (!securityReport || isDeepStrictEqual(latest.securityReport, securityReport))
  )
    return false;
  await syncAppCollections(tx, orgId, app.id, "draft", manifest);
  await tx.insert(localAppVersions).values({
    orgId,
    appId: app.id,
    rev: (latest?.rev ?? 0) + 1,
    html: extracted.html,
    htmlSha256,
    sourceVersion,
    uses: manifest.uses ?? [],
    manifest,
    securityReport,
  });
  await tx
    .update(localApps)
    .set({ updatedAt: new Date(), manifest })
    .where(and(eq(localApps.orgId, orgId), eq(localApps.id, app.id)));
  await pruneRevisions(tx, orgId, app.id);
  return true;
}

export async function syncLocalAppFromArtifact(
  db: ArtifactDeps["db"],
  pubsub: PubSub | undefined,
  orgId: string,
  artifactId: string,
  sourceVersion: number,
  content: ArtifactContent,
  options: AppSyncOptions = {},
): Promise<boolean> {
  const changed = await db.transaction((tx) =>
    syncLocalAppInTransaction(tx, orgId, artifactId, sourceVersion, content, options),
  );
  if (changed) await publishListChanged(pubsub, orgId, "local_apps");
  return changed;
}
