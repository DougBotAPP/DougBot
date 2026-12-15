import {
  type ApiClient,
  ApiError,
  type AppAccessEntry,
  type AppBindingView,
  type AppCollectionView,
  type AppErrorView,
  type AppInviteView,
  type AppManifestV1,
  type AppRecordView,
  type AppReleaseView,
  type AppScanReport,
  type AppSessionSummary,
  type AppUserView,
  isValidSlug,
  type LocalApp,
  type LocalAppDocument,
  type LocalAppRpcRequest,
  type LocalAppRpcResponse,
  normalizeAppSlug,
} from "@dougbot/client";
import { clone, type MockContext, MockNotFoundError } from "./context";

export interface FakeLocalAppEntry {
  app: LocalApp;
  versions: Record<
    number,
    {
      html: string;
      uses: string[];
      manifest?: AppManifestV1;
      securityReport?: AppScanReport | null;
      sourceVersion: number | null;
      createdAt: string;
    }
  >;
  state: Record<string, unknown>;
  releases: AppReleaseView[];
  access: AppAccessEntry[];
  collections: AppCollectionView[];
  records: Record<string, AppRecordView[]>;
  users: AppUserView[];
  invites: AppInviteView[];
  sessions: AppSessionSummary[];
  errors: AppErrorView[];
  bindings: AppBindingView[];
}

export interface FakeLocalApps {
  client: ApiClient["localApps"];
  entries: Map<string, FakeLocalAppEntry>;
  removedStarters: Set<string>;
  takenSlugs: Set<string>;
  onRpc?: (
    orgId: string,
    appId: string,
    input: LocalAppRpcRequest,
  ) => Promise<LocalAppRpcResponse> | LocalAppRpcResponse;
}

const STARTERS: Array<{ id: string; name: string; html: string }> = [
  { id: "la_starter_ledger__", name: "Ledger", html: "<!doctype html><h1>Ledger Starter</h1>" },
  { id: "la_starter_cohorts_", name: "Cohort Studio", html: "<!doctype html><h1>Cohorts Starter</h1>" },
  { id: "la_starter_fleet___", name: "Fleet Telemetry", html: "<!doctype html><h1>Fleet Starter</h1>" },
  { id: "la_starter_bigtable", name: "BigTable", html: "<!doctype html><h1>BigTable Starter</h1>" },
];

function fakeSha256(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const part = ((h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")).repeat(4);
  return part.slice(0, 64);
}

export function createFakeLocalApps(
  ctx: MockContext,
  record: (method: string, ...args: unknown[]) => void,
  artifacts: ApiClient["artifacts"],
): FakeLocalApps {
  const entries = new Map<string, FakeLocalAppEntry>();
  const removedStarters = new Set<string>();
  const takenSlugs = new Set<string>();
  let seq = 1;

  const ensureStarters = () => {
    const iso = ctx.now().toISOString();
    for (const s of STARTERS) {
      if (removedStarters.has(s.id) || entries.has(s.id)) continue;
      entries.set(s.id, {
        app: {
          id: s.id,
          name: s.name,
          icon: null,
          sample: true,
          artifactId: null,
          channelId: null,
          threadId: null,
          agentId: null,
          agentName: null,
          ownerUserId: null,
          latestRev: 1,
          activeRev: 1,
          pinnedRev: null,
          versions: [{ rev: 1, sourceVersion: null, uses: [], createdAt: iso }],
          uses: [],
          chatExists: false,
          sourceExists: false,
          canChange: true,
          canPublish: false,
          site: null,
          createdAt: iso,
          updatedAt: iso,
        },
        versions: {
          1: { html: s.html, uses: [], manifest: { version: 1, uses: [] }, sourceVersion: null, createdAt: iso },
        },
        state: {},
        releases: [],
        access: [],
        collections: [],
        records: {},
        users: [],
        invites: [],
        sessions: [],
        errors: [],
        bindings: [],
      });
    }
  };

  const getEntry = (appId: string): FakeLocalAppEntry => {
    ensureStarters();
    const found = entries.get(appId);
    if (!found) throw new MockNotFoundError("Mini-app not found");
    return found;
  };

  const fake: FakeLocalApps = {
    entries,
    removedStarters,
    takenSlugs,
    client: {
      list: async (orgId) => {
        record("localApps.list", orgId);
        ensureStarters();
        const apps = [...entries.values()].map((e) => clone(e.app));
        return { apps };
      },
      get: async (orgId, appId) => {
        record("localApps.get", orgId, appId);
        return { app: clone(getEntry(appId).app) };
      },
      save: async (orgId, input) => {
        record("localApps.save", orgId, input);
        ensureStarters();
        const existing = [...entries.values()].find((e) => e.app.artifactId === input.artifactId);
        if (existing) return { app: clone(existing.app), created: false };
        const art = await artifacts.get(orgId, input.artifactId);
        const html =
          art.content.kind === "html"
            ? art.content.html
            : art.content.kind === "block" && art.content.html
              ? art.content.html
              : "";
        if (!html.trim()) {
          throw new ApiError(400, "local_app.not_html", "Only HTML pages and blocks can be saved as mini-apps");
        }
        const suffix = String(seq++).padStart(16, "0");
        const id = `la_${suffix}`;
        const iso = ctx.now().toISOString();
        const uses = "uses" in art.content && Array.isArray(art.content.uses) ? art.content.uses : ["state"];
        const [me, orgAgents] = await Promise.all([ctx.lookup.me(), ctx.lookup.agents(orgId)]);
        const agentName =
          art.createdBy.type === "agent" ? (orgAgents.find((a) => a.id === art.createdBy.id)?.name ?? null) : null;
        const manifest: AppManifestV1 = input.manifest ?? { version: 1, uses };
        const app: LocalApp = {
          id,
          name: (input.name ?? art.title) || "Mini-app",
          icon: null,
          sample: false,
          artifactId: art.id,
          channelId: art.channelId,
          threadId: art.threadId,
          agentId: art.createdBy.type === "agent" ? art.createdBy.id : null,
          agentName,
          ownerUserId: me?.user.id ?? null,
          latestRev: 1,
          activeRev: 1,
          pinnedRev: null,
          versions: [{ rev: 1, sourceVersion: art.version, uses, createdAt: iso }],
          uses,
          chatExists: Boolean(art.channelId),
          sourceExists: true,
          canChange: true,
          canPublish: true,
          site: null,
          createdAt: iso,
          updatedAt: iso,
        };
        entries.set(id, {
          app,
          versions: { 1: { html, uses, manifest, sourceVersion: art.version, createdAt: iso } },
          state: {},
          releases: [],
          access: [],
          collections: (manifest.collections ?? []).map((c) => ({
            ...c,
            appId: id,
            env: "draft",
            approvedWriteFields: c.approvedWriteFields ?? [],
            recordsCount: 0,
            bytesUsed: 0,
            createdAt: iso,
            updatedAt: iso,
          })),
          records: {},
          users: [],
          invites: [],
          sessions: [],
          errors: [],
          bindings: [],
        });
        return { app: clone(app), created: true };
      },
      update: async (orgId, appId, input) => {
        record("localApps.update", orgId, appId, input);
        const entry = getEntry(appId);
        if (input.name !== undefined) entry.app.name = input.name.trim() || entry.app.name;
        if (input.pinnedRev !== undefined) {
          entry.app.pinnedRev = input.pinnedRev;
          entry.app.activeRev = input.pinnedRev ?? entry.app.latestRev;
          entry.app.uses = entry.versions[entry.app.activeRev]?.uses ?? [];
        }
        entry.app.updatedAt = new Date().toISOString();
        return { app: clone(entry.app) };
      },
      remove: async (orgId, appId) => {
        record("localApps.remove", orgId, appId);
        const entry = getEntry(appId);
        entries.delete(appId);
        if (entry.app.sample) removedStarters.add(appId);
        return { removed: true };
      },
      restoreStarter: async (orgId, appId) => {
        record("localApps.restoreStarter", orgId, appId);
        removedStarters.delete(appId);
        ensureStarters();
        return { app: clone(getEntry(appId).app) };
      },
      document: async (orgId, appId, rev) => {
        record("localApps.document", orgId, appId, rev);
        const entry = getEntry(appId);
        const targetRev = rev ?? entry.app.activeRev;
        const ver = entry.versions[targetRev];
        if (!ver) throw new MockNotFoundError("Version not found");
        const doc: LocalAppDocument = {
          app: clone(entry.app),
          rev: targetRev,
          html: ver.html,
          manifest: ver.manifest ?? { version: 1, uses: ver.uses },
          securityReport: ver.securityReport ?? null,
          uses: [...ver.uses],
          can: {
            state: !entry.app.sample,
            connectors: !entry.app.sample && ver.uses.some((u) => u !== "state"),
          },
        };
        return { document: doc };
      },
      rpc: async (orgId, appId, input) => {
        record("localApps.rpc", orgId, appId, input);
        if (fake.onRpc) return fake.onRpc(orgId, appId, input);
        const entry = getEntry(appId);
        if (entry.app.sample) {
          return { ok: false, error: { code: "forbidden", message: "Starter sample apps cannot run RPC" } };
        }
        const params = input.params ?? {};
        if (input.method === "dougbot/state/get") {
          return { ok: true, result: { value: entry.state[String(params.key ?? "")] ?? null } };
        }
        if (input.method === "dougbot/state/set") {
          entry.state[String(params.key ?? "")] = params.value;
          return { ok: true, result: { key: String(params.key ?? ""), saved: true } };
        }
        if (input.method === "dougbot/state/keys") {
          return { ok: true, result: { keys: Object.keys(entry.state).sort() } };
        }
        return { ok: false, error: { code: "unknown_method", message: `Unknown method ${input.method}` } };
      },
      slugCheck: async (orgId, rawSlug, appId) => {
        record("localApps.slugCheck", orgId, rawSlug, appId);
        const slug = normalizeAppSlug(rawSlug);
        if (!isValidSlug(slug)) return { slug, available: false, reason: "invalid" };
        const ownerEntry = [...entries.values()].find((e) => e.app.site?.slug === slug);
        const taken = takenSlugs.has(slug) || (ownerEntry !== undefined && ownerEntry.app.id !== appId);
        return { slug, available: !taken, reason: taken ? "taken" : null };
      },
      scan: async (orgId, appId, input) => {
        record("localApps.scan", orgId, appId, input);
        const entry = getEntry(appId);
        const rev = input?.rev ?? entry.app.activeRev;
        const ver = entry.versions[rev];
        if (!ver) throw new MockNotFoundError("Version not found");
        const report: AppScanReport = ver.securityReport ?? {
          scannerVersion: 1,
          ok: true,
          blocked: false,
          findings: [],
          htmlSha256: fakeSha256(ver.html),
          scannedAt: ctx.now().toISOString(),
        };
        return { report: clone(report), rev };
      },
      publish: async (orgId, appId, input) => {
        record("localApps.publish", orgId, appId, input);
        const entry = getEntry(appId);
        const ver = entry.versions[input.rev];
        if (!ver) throw new MockNotFoundError("Version not found");
        const slug = normalizeAppSlug(input.slug ?? entry.app.site?.slug ?? "");
        if (!isValidSlug(slug)) throw new ApiError(400, "local_app.slug_invalid", "Invalid app slug");
        const iso = ctx.now().toISOString();
        const n = entry.releases.length + 1;
        const manifest = input.manifest ?? ver.manifest ?? { version: 1 as const, uses: ver.uses };
        for (const col of manifest.collections ?? []) {
          if (!entry.collections.some((c) => c.env === "live" && c.name === col.name)) {
            entry.collections.push({
              ...col,
              appId,
              env: "live",
              approvedWriteFields: col.approvedWriteFields ?? [],
              recordsCount: 0,
              bytesUsed: 0,
              createdAt: iso,
              updatedAt: iso,
            });
          }
        }
        const release: AppReleaseView = {
          id: `rel-${appId}-${n}`,
          appId,
          n,
          rev: input.rev,
          htmlSha256: input.htmlSha256,
          manifest,
          scan: ver.securityReport ?? {
            scannerVersion: 1,
            ok: true,
            blocked: false,
            findings: [],
            htmlSha256: input.htmlSha256,
            scannedAt: iso,
          },
          scannerVersion: 1,
          publishedByUserId: entry.app.ownerUserId,
          createdAt: iso,
        };
        entry.releases.unshift(release);
        entry.app.site = {
          appId,
          slug,
          visibility: input.visibility ?? entry.app.site?.visibility ?? "workspace",
          authPolicy: input.authPolicy ?? entry.app.site?.authPolicy ?? "optional",
          allowAnonInbox: Boolean(input.allowAnonInbox),
          searchable: Boolean(input.searchable),
          currentReleaseId: release.id,
          currentRelease: release,
          accessEpoch: (entry.app.site?.accessEpoch ?? 0) + 1,
          publishedAt: iso,
          pausedAt: null,
          suspendedAt: null,
          createdAt: entry.app.site?.createdAt ?? iso,
          updatedAt: iso,
        };
        return { release: clone(release), app: clone(entry.app) };
      },
      unpublish: async (orgId, appId) => {
        record("localApps.unpublish", orgId, appId);
        const entry = getEntry(appId);
        if (entry.app.site) {
          entry.app.site.currentReleaseId = null;
          entry.app.site.currentRelease = null;
          entry.app.site.publishedAt = null;
        }
        return { unpublished: true };
      },
      rollback: async (orgId, appId, input) => {
        record("localApps.rollback", orgId, appId, input);
        const entry = getEntry(appId);
        const target = entry.releases.find((r) => r.n === input.releaseN);
        if (!target) throw new MockNotFoundError("Release not found");
        if (entry.app.site) {
          entry.app.site.currentReleaseId = target.id;
          entry.app.site.currentRelease = target;
        }
        return { release: clone(target) };
      },
      releases: async (orgId, appId) => {
        record("localApps.releases", orgId, appId);
        return { releases: clone(getEntry(appId).releases) };
      },
      getAccess: async (orgId, appId) => {
        record("localApps.getAccess", orgId, appId);
        return { entries: clone(getEntry(appId).access) };
      },
      updateAccess: async (orgId, appId, entriesList) => {
        record("localApps.updateAccess", orgId, appId, entriesList);
        const entry = getEntry(appId);
        entry.access = clone(entriesList);
        return { site: clone(entry.app.site ?? null) };
      },
      pause: async (orgId, appId, paused) => {
        record("localApps.pause", orgId, appId, paused);
        const entry = getEntry(appId);
        if (entry.app.site) {
          entry.app.site.pausedAt = paused ? ctx.now().toISOString() : null;
        }
        return { site: clone(entry.app.site ?? null) };
      },
      collections: async (orgId, appId, env) => {
        record("localApps.collections", orgId, appId, env);
        const cols = getEntry(appId).collections.filter((c) => !env || c.env === env);
        return { collections: clone(cols) };
      },
      previewDb: async (orgId, appId, op, input) => {
        record("localApps.previewDb", orgId, appId, op, input);
        const entry = getEntry(appId);
        const key = `${input.env ?? "draft"}:${input.collection}`;
        const list = entry.records[key] ?? [];
        if (op === "list") return { ok: true, result: { records: clone(list), nextCursor: null } };
        if (op === "get") {
          const found = list.find((r) => r.id === input.id);
          if (!found) throw new MockNotFoundError("Record not found");
          return { ok: true, result: clone(found) };
        }
        if (op === "create") {
          const iso = ctx.now().toISOString();
          const row: AppRecordView = {
            id: crypto.randomUUID(),
            data: clone(input.data ?? {}),
            version: 1,
            createdAt: iso,
            updatedAt: iso,
          };
          entry.records[key] = [row, ...list];
          return { ok: true, result: clone(row) };
        }
        if (op === "update") {
          const found = list.find((r) => r.id === input.id);
          if (!found) throw new MockNotFoundError("Record not found");
          found.data = { ...found.data, ...clone(input.data ?? {}) };
          found.version += 1;
          found.updatedAt = ctx.now().toISOString();
          return { ok: true, result: clone(found) };
        }
        if (op === "delete") {
          entry.records[key] = list.filter((r) => r.id !== input.id);
          return { ok: true, result: { deleted: true } };
        }
        return { ok: true, result: { value: list.length } };
      },
      users: async (orgId, appId) => {
        record("localApps.users", orgId, appId);
        const entry = getEntry(appId);
        return {
          users: clone(entry.users),
          invites: clone(entry.invites),
          sessions: clone(entry.sessions),
        };
      },
      createInvite: async (orgId, appId, input) => {
        record("localApps.createInvite", orgId, appId, input);
        const entry = getEntry(appId);
        const iso = ctx.now().toISOString();
        const invite: AppInviteView = {
          id: crypto.randomUUID(),
          appId,
          email: input.email?.trim().toLowerCase() ?? null,
          domain: input.domain?.trim().toLowerCase() ?? null,
          invitedByUserId: entry.app.ownerUserId,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
          createdAt: iso,
        };
        entry.invites.unshift(invite);
        return { invite: clone(invite), token: `tok_${invite.id.slice(0, 12)}` };
      },
      revokeSession: async (orgId, appId, sessionId) => {
        record("localApps.revokeSession", orgId, appId, sessionId);
        const entry = getEntry(appId);
        const before = entry.sessions.length;
        entry.sessions = entry.sessions.filter((s) => s.id !== sessionId);
        return { revoked: entry.sessions.length < before };
      },
      errors: async (orgId, appId) => {
        record("localApps.errors", orgId, appId);
        return { errors: clone(getEntry(appId).errors) };
      },
      reportError: async (orgId, appId, input) => {
        record("localApps.reportError", orgId, appId, input);
        const entry = getEntry(appId);
        const iso = ctx.now().toISOString();
        entry.errors.unshift({
          id: crypto.randomUUID(),
          appId,
          releaseN: null,
          rev: input.rev ?? entry.app.activeRev,
          fingerprint: fakeSha256(input.message),
          message: input.message,
          stack: input.stack ?? null,
          occurrences: 1,
          firstSeenAt: iso,
          lastSeenAt: iso,
        });
        return { recorded: true };
      },
      bindings: async (orgId, appId) => {
        record("localApps.bindings", orgId, appId);
        return { bindings: clone(getEntry(appId).bindings) };
      },
      putBinding: async (orgId, appId, input) => {
        record("localApps.putBinding", orgId, appId, input);
        const entry = getEntry(appId);
        const iso = ctx.now().toISOString();
        if ("id" in input) {
          const found = entry.bindings.find((b) => b.id === input.id);
          if (!found) throw new MockNotFoundError("Binding not found");
          found.enabled = input.enabled;
          found.updatedAt = iso;
          return { binding: clone(found) };
        }
        const created: AppBindingView = {
          id: crypto.randomUUID(),
          appId,
          triggerKind: input.triggerKind,
          collection: input.collection ?? null,
          actionName: input.actionName ?? null,
          routineId: input.routineId,
          agentId: entry.app.agentId,
          enabled: true,
          lastTriggeredAt: null,
          createdAt: iso,
          updatedAt: iso,
        };
        entry.bindings.unshift(created);
        return { binding: clone(created) };
      },
    },
  };
  return fake;
}
