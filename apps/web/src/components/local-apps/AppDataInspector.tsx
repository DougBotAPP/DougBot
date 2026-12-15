import {
  type AppCollectionView,
  type AppEnvironment,
  type AppErrorView,
  type AppRecordView,
  type LocalApp,
  useApi,
  useAuthConfig,
  useCreateLocalAppInvite,
  useLocalAppBindings,
  useLocalAppCollections,
  useLocalAppErrors,
  useLocalAppPreviewRecords,
  useLocalAppReleases,
  useLocalAppUsers,
  usePutLocalAppBinding,
  useRevokeLocalAppSession,
  useRollbackLocalApp,
} from "@dougbot/client";
import { formatBytes } from "@dougbot/client/lib/files";
import { Button, Chip, EmptyState, Input, Segmented, Select, Spinner, Switch, TabPanel, Tabs } from "@dougbot/ui";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SidePanel } from "@/components/SidePanel";
import { useToast } from "@/lib/toast";
import { appLiveUrl, useLocalAppError } from "./words";

export type AppInspectorTab = "data" | "users" | "releases" | "diagnostics";

export function csvEscape(value: unknown): string {
  const str =
    value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  if (typeof value === "string" && /^\s*[=+@-]/.test(str)) return `"'${str.replaceAll('"', '""')}"`;
  if (/[",\n\r]/.test(str)) return `"${str.replaceAll('"', '""')}"`;
  return str;
}

function triggerClientDownload(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    a.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/**
 * Drawer/side panel inside `LocalAppView` inspecting collections & records (with CSV/JSON export),
 * users/invites/sessions, releases & 1-click rollback, and runtime errors ("Fix with agent") + bindings.
 */
export function AppDataInspector({
  open,
  orgId,
  app,
  initialTab = "data",
  onClose,
}: {
  open: boolean;
  orgId: string;
  app: LocalApp;
  initialTab?: AppInspectorTab;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<AppInspectorTab>(initialTab);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  if (!open) return null;

  return (
    <SidePanel label={t("localApps.inspector.title")} onClose={onClose} className="la-inspector" dock>
      <div className="la-inspector__head">
        <h2 className="la-inspector__title">{t("localApps.inspector.title")}</h2>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          iconOnly
          icon="close"
          aria-label={t("common.close")}
          onClick={onClose}
        />
      </div>

      <div className="la-inspector__body">
        <Tabs<AppInspectorTab>
          value={tab}
          onValueChange={setTab}
          label={t("localApps.inspector.title")}
          items={[
            { value: "data", label: t("localApps.inspector.tabData") },
            { value: "users", label: t("localApps.inspector.tabUsers") },
            { value: "releases", label: t("localApps.inspector.tabReleases") },
            { value: "diagnostics", label: t("localApps.inspector.tabDiagnostics") },
          ]}
        >
          <TabPanel value="data">
            <DataTab orgId={orgId} app={app} />
          </TabPanel>
          <TabPanel value="users">
            <UsersTab orgId={orgId} app={app} />
          </TabPanel>
          <TabPanel value="releases">
            <ReleasesTab orgId={orgId} app={app} />
          </TabPanel>
          <TabPanel value="diagnostics">
            <DiagnosticsTab orgId={orgId} app={app} />
          </TabPanel>
        </Tabs>
      </div>
    </SidePanel>
  );
}

function DataTab({ orgId, app }: { orgId: string; app: LocalApp }) {
  const { t, i18n } = useTranslation();
  const [env, setEnv] = useState<AppEnvironment>(app.site?.currentReleaseId ? "live" : "draft");
  const collectionsQuery = useLocalAppCollections(orgId, app.id, env);
  const collections = collectionsQuery.data ?? [];
  const [selectedName, setSelectedName] = useState<string>("");

  const activeCollection: AppCollectionView | undefined = useMemo(
    () => collections.find((c) => c.name === selectedName) ?? collections[0],
    [collections, selectedName],
  );

  const recordsQuery = useLocalAppPreviewRecords(orgId, app.id, env, activeCollection?.name, Boolean(activeCollection));
  const records: AppRecordView[] = recordsQuery.data?.records ?? [];
  const columns = useMemo(() => {
    if (!activeCollection) return [];
    const schemaCols = Object.keys(activeCollection.fields);
    if (schemaCols.length > 0) return schemaCols;
    const keys = new Set<string>();
    for (const r of records) for (const k of Object.keys(r.data)) keys.add(k);
    return [...keys];
  }, [activeCollection, records]);

  const presetLabel = (preset: AppCollectionView["preset"]) => {
    const map: Record<AppCollectionView["preset"], string> = {
      personal: t("localApps.inspector.presetPersonal"),
      shared: t("localApps.inspector.presetShared"),
      published: t("localApps.inspector.presetPublished"),
      inbox: t("localApps.inspector.presetInbox"),
      team: t("localApps.inspector.presetTeam"),
    };
    return map[preset];
  };

  const handleExportCsv = () => {
    if (!activeCollection) return;
    const header = ["id", ...columns, "updatedAt"];
    const lines = [
      header.map(csvEscape).join(","),
      ...records.map((r) => [r.id, ...columns.map((c) => r.data[c]), r.updatedAt].map(csvEscape).join(",")),
    ];
    triggerClientDownload(`${activeCollection.name}-${env}.csv`, lines.join("\n"), "text/csv;charset=utf-8");
  };

  const handleExportJson = () => {
    if (!activeCollection) return;
    triggerClientDownload(
      `${activeCollection.name}-${env}.json`,
      JSON.stringify(records, null, 2),
      "application/json;charset=utf-8",
    );
  };

  return (
    <div className="la-insp-section">
      <div className="la-insp-bar">
        <Segmented<AppEnvironment>
          value={env}
          onValueChange={setEnv}
          label={t("localApps.inspector.tabData")}
          options={[
            { value: "draft", label: t("localApps.inspector.envDraft") },
            { value: "live", label: t("localApps.inspector.envLive") },
          ]}
        />
      </div>

      {collectionsQuery.isLoading ? (
        <div className="la-insp-loading">
          <Spinner />
        </div>
      ) : collections.length === 0 ? (
        <EmptyState icon="database" title={t("localApps.inspector.noCollections")} />
      ) : (
        <>
          <div className="la-insp-bar">
            <Select
              size="sm"
              aria-label={t("localApps.inspector.collectionLabel")}
              value={activeCollection?.name ?? ""}
              onValueChange={setSelectedName}
              options={collections.map((c) => ({ value: c.name, label: c.name }))}
            />
            {activeCollection && (
              <div className="la-insp-meta">
                <Chip tone="info">{presetLabel(activeCollection.preset)}</Chip>
                <span className="la-insp-stat tabular">
                  {t("localApps.inspector.rowsCount", { count: activeCollection.recordsCount })}
                </span>
                <span className="la-insp-stat tabular">{formatBytes(i18n.language, activeCollection.bytesUsed)}</span>
              </div>
            )}
          </div>

          <div className="la-insp-actions">
            <Button type="button" size="sm" variant="default" icon="download" onClick={handleExportCsv}>
              {t("localApps.inspector.exportCsv")}
            </Button>
            <Button type="button" size="sm" variant="default" icon="download" onClick={handleExportJson}>
              {t("localApps.inspector.exportJson")}
            </Button>
          </div>

          {recordsQuery.isLoading ? (
            <div className="la-insp-loading">
              <Spinner />
            </div>
          ) : records.length === 0 ? (
            <p className="la-insp-empty">{t("localApps.inspector.noRecords")}</p>
          ) : (
            <div className="la-insp-table-wrap">
              <table className="la-insp-table">
                <thead>
                  <tr>
                    {columns.map((col) => (
                      <th key={col}>{col}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {records.map((rec) => (
                    <tr key={rec.id}>
                      {columns.map((col) => {
                        const val = rec.data[col];
                        const shown =
                          val === null || val === undefined
                            ? ""
                            : typeof val === "object"
                              ? JSON.stringify(val)
                              : String(val);
                        return <td key={col}>{shown}</td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function UsersTab({ orgId, app }: { orgId: string; app: LocalApp }) {
  const { t } = useTranslation();
  const toast = useToast();
  const say = useLocalAppError();
  const auth = useAuthConfig().data;
  const usersQuery = useLocalAppUsers(orgId, app.id);
  const createInvite = useCreateLocalAppInvite(orgId, app.id);
  const revokeSession = useRevokeLocalAppSession(orgId, app.id);

  const [inviteTarget, setInviteTarget] = useState("");
  const [lastToken, setLastToken] = useState<string | null>(null);

  const handleInvite = async () => {
    const trimmed = inviteTarget.trim().toLowerCase();
    if (!trimmed) return;
    const payload = trimmed.includes("@") ? { email: trimmed } : { domain: trimmed };
    try {
      const res = await createInvite.mutateAsync(payload);
      setLastToken(res.token);
      setInviteTarget("");
      toast.show(t("localApps.inspector.inviteCreated"), "success");
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  const handleCopyInvite = async () => {
    if (!lastToken || !app.site?.slug || !auth) return;
    const base = appLiveUrl(app.site.slug, auth.appsDomain, auth.appsHostPrefix);
    const link = `${base}/#invite=${encodeURIComponent(lastToken)}`;
    try {
      await navigator.clipboard.writeText(link);
      toast.show(t("localApps.inspector.inviteCopied"), "success");
    } catch {
      toast.show(link, "neutral");
    }
  };

  const handleRevoke = async (sessionId: string) => {
    try {
      await revokeSession.mutateAsync(sessionId);
      toast.show(t("localApps.inspector.sessionRevoked"), "neutral");
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  if (usersQuery.isLoading) {
    return (
      <div className="la-insp-loading">
        <Spinner />
      </div>
    );
  }

  const users = usersQuery.data?.users ?? [];
  const invites = usersQuery.data?.invites ?? [];
  const sessions = usersQuery.data?.sessions ?? [];

  return (
    <div className="la-insp-section">
      <div className="la-insp-group">
        <h3 className="la-insp-heading">{t("localApps.inspector.invitesHeading")}</h3>
        <form
          className="la-insp-invite-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleInvite();
          }}
        >
          <Input
            value={inviteTarget}
            onChange={(e) => setInviteTarget(e.target.value)}
            placeholder={t("localApps.inspector.invitePlaceholder")}
            aria-label={t("localApps.inspector.invitesHeading")}
          />
          <Button
            type="submit"
            size="md"
            variant="primary"
            loading={createInvite.isPending}
            disabled={!inviteTarget.trim() || createInvite.isPending}
          >
            {t("localApps.inspector.inviteSend")}
          </Button>
        </form>
        {lastToken && (
          <div className="la-insp-row">
            <span className="la-insp-mono">{lastToken.slice(0, 16)}...</span>
            <Button type="button" size="sm" variant="default" icon="copy" onClick={() => void handleCopyInvite()}>
              {t("localApps.inspector.inviteCopyToken")}
            </Button>
          </div>
        )}
        {invites.length > 0 && (
          <ul className="la-insp-list">
            {invites.map((inv) => (
              <li key={inv.id} className="la-insp-row">
                <span className="la-insp-text">{inv.email ?? inv.domain}</span>
                <Chip>
                  {inv.acceptedAt ? t("localApps.inspector.bindingEnabled") : t("localApps.card.invitedStatus")}
                </Chip>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="la-insp-group">
        <h3 className="la-insp-heading">{t("localApps.inspector.usersHeading")}</h3>
        {users.length === 0 ? (
          <p className="la-insp-empty">{t("localApps.inspector.noUsers")}</p>
        ) : (
          <ul className="la-insp-list">
            {users.map((u) => (
              <li key={u.id} className="la-insp-row">
                <span className="la-insp-text">
                  <strong>{u.name ?? u.email ?? u.id}</strong>
                  {u.email && u.name && <span className="la-insp-sub">{u.email}</span>}
                </span>
                <Chip>{u.kind}</Chip>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="la-insp-group">
        <h3 className="la-insp-heading">{t("localApps.inspector.sessionsHeading")}</h3>
        {sessions.length === 0 ? (
          <p className="la-insp-empty">{t("localApps.inspector.noSessions")}</p>
        ) : (
          <ul className="la-insp-list">
            {sessions.map((s) => (
              <li key={s.id} className="la-insp-row">
                <span className="la-insp-mono">{s.id.slice(0, 12)}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={revokeSession.isPending}
                  onClick={() => void handleRevoke(s.id)}
                >
                  {t("localApps.inspector.revokeSession")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function ReleasesTab({ orgId, app }: { orgId: string; app: LocalApp }) {
  const { t } = useTranslation();
  const toast = useToast();
  const say = useLocalAppError();
  const releasesQuery = useLocalAppReleases(orgId, app.id);
  const rollback = useRollbackLocalApp(orgId, app.id);

  if (releasesQuery.isLoading) {
    return (
      <div className="la-insp-loading">
        <Spinner />
      </div>
    );
  }

  const releases = releasesQuery.data ?? [];
  if (releases.length === 0) {
    return <EmptyState icon="clock" title={t("localApps.inspector.noReleases")} />;
  }

  const handleRollback = async (n: number) => {
    try {
      await rollback.mutateAsync({ releaseN: n, acknowledgeWarnings: true });
      toast.show(t("localApps.inspector.rolledBackToast", { n }), "success");
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  return (
    <ul className="la-insp-list">
      {releases.map((rel) => {
        const isCurrent = app.site?.currentReleaseId === rel.id;
        return (
          <li key={rel.id} className="la-insp-card">
            <div className="la-insp-row">
              <span className="la-insp-text">
                <strong>{t("localApps.inspector.releaseNumber", { n: rel.n })}</strong>
                <span className="la-insp-sub">
                  v{rel.rev} · <code className="la-insp-mono">{rel.htmlSha256.slice(0, 12)}</code>
                </span>
              </span>
              {isCurrent ? (
                <Chip tone="done">{t("localApps.inspector.currentRelease")}</Chip>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  icon="undo"
                  disabled={rollback.isPending}
                  onClick={() => void handleRollback(rel.n)}
                >
                  {t("localApps.inspector.rollback")}
                </Button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function DiagnosticsTab({ orgId, app }: { orgId: string; app: LocalApp }) {
  const { t } = useTranslation();
  const api = useApi();
  const toast = useToast();
  const say = useLocalAppError();
  const errorsQuery = useLocalAppErrors(orgId, app.id);
  const bindingsQuery = useLocalAppBindings(orgId, app.id);
  const putBinding = usePutLocalAppBinding(orgId, app.id);
  const [sendingErrId, setSendingErrId] = useState<string | null>(null);

  const handleFixWithAgent = async (diagnostic: AppErrorView) => {
    const prompt = t("localApps.inspector.fixPromptTemplate", {
      appId: app.id,
      name: app.name,
      message: diagnostic.message,
    });
    if (!app.channelId) {
      await navigator.clipboard?.writeText(prompt).catch(() => {});
      toast.show(t("localApps.inspector.fixPromptSent"), "success");
      return;
    }
    setSendingErrId(diagnostic.id);
    try {
      await api.chat.post(orgId, app.channelId, {
        body: prompt,
        ...(app.threadId ? { threadId: app.threadId } : {}),
      });
      toast.show(t("localApps.inspector.fixPromptSent"), "success");
    } catch (error) {
      toast.show(say(error), "error");
    } finally {
      setSendingErrId(null);
    }
  };

  const handleToggleBinding = async (id: string, enabled: boolean) => {
    try {
      await putBinding.mutateAsync({ id, enabled });
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  const errList = errorsQuery.data ?? [];
  const bindings = bindingsQuery.data ?? [];

  return (
    <div className="la-insp-section">
      <div className="la-insp-group">
        <h3 className="la-insp-heading">{t("localApps.inspector.errorsHeading")}</h3>
        {errorsQuery.isLoading ? (
          <div className="la-insp-loading">
            <Spinner />
          </div>
        ) : errList.length === 0 ? (
          <p className="la-insp-empty">{t("localApps.inspector.noErrors")}</p>
        ) : (
          <ul className="la-insp-list">
            {errList.map((diagnostic) => (
              <li key={diagnostic.id} className="la-insp-card">
                <div className="la-insp-row">
                  <span className="la-insp-text">
                    <strong>{diagnostic.message}</strong>
                    <span className="la-insp-sub">
                      v{diagnostic.rev} · {t("localApps.inspector.occurrences", { count: diagnostic.occurrences })}
                    </span>
                  </span>
                </div>
                <div className="la-insp-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    icon="sparkle"
                    loading={sendingErrId === diagnostic.id}
                    disabled={sendingErrId === diagnostic.id}
                    onClick={() => void handleFixWithAgent(diagnostic)}
                  >
                    {t("localApps.inspector.fixWithAgent")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="la-insp-group">
        <h3 className="la-insp-heading">{t("localApps.inspector.bindingsHeading")}</h3>
        {bindingsQuery.isLoading ? (
          <div className="la-insp-loading">
            <Spinner />
          </div>
        ) : bindings.length === 0 ? (
          <p className="la-insp-empty">{t("localApps.inspector.noBindings")}</p>
        ) : (
          <ul className="la-insp-list">
            {bindings.map((b) => (
              <li key={b.id} className="la-insp-row">
                <span className="la-insp-text">
                  <strong>{b.collection ?? b.actionName ?? b.triggerKind}</strong>
                  <span className="la-insp-sub">{b.triggerKind}</span>
                </span>
                <Switch
                  checked={b.enabled}
                  onCheckedChange={(next) => void handleToggleBinding(b.id, next)}
                  aria-label={t("localApps.inspector.bindingToggle")}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
