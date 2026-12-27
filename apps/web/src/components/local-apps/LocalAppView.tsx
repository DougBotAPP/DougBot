import {
  useAuthConfig,
  useLocalApp,
  useLocalAppDocument,
  usePauseLocalApp,
  useRemoveLocalApp,
  useUpdateLocalApp,
} from "@dougbot/client";
import {
  Alert,
  Button,
  Chip,
  EmptyState,
  Icon,
  Input,
  Menu,
  MenuItem,
  MenuSeparator,
  Popover,
  Select,
  Spinner,
} from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState } from "@/components/Loading";
import { desktopHasLocalApps, inLocalAppWindow, type LocalAppInstalledEntry, localAppDesktop } from "@/lib/desktop";
import { useToast } from "@/lib/toast";
import type { AppInspectorTab } from "./AppDataInspector";
import { LocalAppFrame } from "./LocalAppFrame";
import { useLocalAppError, useLocalAppsWords } from "./words";
import "./local-apps.css";

const LazyAppDataInspector = lazy(() => import("./AppDataInspector").then((m) => ({ default: m.AppDataInspector })));
const LazyAppShareDialog = lazy(() => import("./AppShareDialog").then((m) => ({ default: m.AppShareDialog })));

/**
 * Full-bleed DougBot App view:
 * - Left: Back button
 * - Center: `[globe] <App Name> · <Visibility>` status & revision switcher pill
 * - Right: `...` overflow menu (Database & Users, Releases & Rollback, Security Check, Bindings & Routines,
 *   Pause/Resume, Desktop window / install, Open Chat, Delete) + primary `Share` / `Publish` button.
 * Adapted from OpenMausBot (`src/components/published-apps/LocalAppView.tsx`, Apache-2.0).
 */
export function LocalAppView({
  orgId,
  appId,
  standalone = false,
}: {
  orgId: string;
  appId: string;
  standalone?: boolean;
}) {
  const auth = useAuthConfig();
  const w = useLocalAppsWords();
  const rootClass = standalone ? "la-view la-view--window" : "la-view";

  if (auth.isLoading) {
    return (
      <div className={rootClass}>
        <div className="la-frame__state" aria-busy="true">
          <Spinner />
          <span>{w.frame.loading}</span>
        </div>
      </div>
    );
  }

  if (auth.data?.localApps !== true) {
    return (
      <div className={rootClass}>
        <div className="la-frame__state">
          <EmptyState size="page" icon="layers" title={w.frame.disabledTitle}>
            {w.frame.disabledText}
          </EmptyState>
        </div>
      </div>
    );
  }

  return <LocalAppRuntime orgId={orgId} appId={appId} standalone={standalone} />;
}

function LocalAppRuntime({ orgId, appId, standalone = false }: { orgId: string; appId: string; standalone?: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const toast = useToast();
  const w = useLocalAppsWords();
  const say = useLocalAppError();

  const [selectedRev, setSelectedRev] = useState<number | undefined>(undefined);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState("");
  const [installedEntry, setInstalledEntry] = useState<LocalAppInstalledEntry | undefined>(undefined);
  const [desktopBusy, setDesktopBusy] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<AppInspectorTab>("data");

  const appQuery = useLocalApp(orgId, appId);
  const docQuery = useLocalAppDocument(orgId, appId, selectedRev);
  const update = useUpdateLocalApp(orgId);
  const remove = useRemoveLocalApp(orgId);
  const pause = usePauseLocalApp(orgId, appId);

  const app = appQuery.data;
  const doc = docQuery.data;
  const hasDesktop = desktopHasLocalApps() || inLocalAppWindow();

  const refreshInstalled = useCallback(async () => {
    if (!hasDesktop) return;
    try {
      const list = await localAppDesktop.listInstalled(orgId);
      setInstalledEntry(list.find((item) => item.appId === appId));
    } catch {
      // Ignore if launcher metadata isn't readable yet.
    }
  }, [hasDesktop, orgId, appId]);

  useEffect(() => {
    void refreshInstalled();
  }, [refreshInstalled]);

  useEffect(() => {
    if (app) {
      document.title = app.name;
    }
  }, [app]);

  if (appQuery.isLoading) {
    return (
      <div className={standalone ? "la-view la-view--window" : "la-view"}>
        <div className="la-frame__state" aria-busy="true">
          <Spinner />
          <span>{w.frame.loading}</span>
        </div>
      </div>
    );
  }

  if (appQuery.isError || !app) {
    return (
      <div className={standalone ? "la-view la-view--window" : "la-view"}>
        <div className="la-frame__state">
          <EmptyState
            size="page"
            icon="layers"
            title={w.frame.notFoundTitle}
            actions={
              !standalone ? (
                <Button asChild>
                  <Link to="/org/$orgId/apps" params={{ orgId }}>
                    {w.frame.backToApps}
                  </Link>
                </Button>
              ) : undefined
            }
          >
            {w.frame.notFoundText}
          </EmptyState>
        </div>
      </div>
    );
  }

  const shownRev = selectedRev ?? doc?.rev ?? app.activeRev;
  const isPinnedRev = app.pinnedRev !== null && app.pinnedRev === shownRev;
  const connectorUses = app.uses.filter((u) => u !== "state");
  const hasShortcut = Boolean(installedEntry?.desktopPath);
  const isInstalled = Boolean(installedEntry?.launcherPath || installedEntry?.installedAt);
  const isPublished = Boolean(app.site?.currentReleaseId);
  const isPaused = Boolean(app.site?.pausedAt);

  const visibilityLabel = (() => {
    if (!isPublished) return t("localApps.card.draft");
    if (isPaused) return t("localApps.card.pausedStatus");
    switch (app.site?.visibility) {
      case "public":
        return t("localApps.view.visibilityPublic");
      case "invited":
        return t("localApps.view.visibilityInvited");
      case "workspace":
        return t("localApps.view.visibilityWorkspace");
      default:
        return t("localApps.view.visibilityPrivate");
    }
  })();

  const openInspector = (tab: AppInspectorTab) => {
    setInspectorTab(tab);
    setInspectorOpen(true);
  };

  const startRename = () => {
    setDraft(app.name);
    setRenaming(true);
  };

  const commitRename = async () => {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === app.name) {
      setDraft(app.name);
      setRenaming(false);
      return;
    }
    try {
      await update.mutateAsync({ appId: app.id, input: { name: trimmed } });
      toast.show(w.savedName, "success");
      setRenaming(false);
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  const togglePin = async () => {
    try {
      if (isPinnedRev) {
        await update.mutateAsync({ appId: app.id, input: { pinnedRev: null } });
        setSelectedRev(undefined);
        toast.show(w.versions.unpinnedToast, "neutral");
      } else {
        await update.mutateAsync({ appId: app.id, input: { pinnedRev: shownRev } });
        toast.show(w.versions.pinnedToast(shownRev), "success");
      }
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  const handleTogglePause = async () => {
    const toastMessage = isPaused ? t("localApps.view.resumedToast") : t("localApps.view.pausedToast");
    try {
      await pause.mutateAsync(!isPaused);
      toast.show(toastMessage, "neutral");
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  const handleDesktopToggle = async () => {
    setDesktopBusy(true);
    try {
      if (hasShortcut) {
        await localAppDesktop.removeFromDesktop(orgId, app.id);
        toast.show(w.removedFromDesktop, "neutral");
      } else {
        await localAppDesktop.addToDesktop(orgId, app.id, app.name);
        toast.show(w.addedToDesktop, "success");
      }
      await refreshInstalled();
    } catch (error) {
      toast.show(say(error), "error");
    }
    setDesktopBusy(false);
  };

  const handleInstallToggle = async () => {
    setDesktopBusy(true);
    try {
      if (isInstalled) {
        await localAppDesktop.uninstall(orgId, app.id);
        toast.show(w.uninstalled, "neutral");
      } else {
        await localAppDesktop.install(orgId, app.id, app.name);
        toast.show(w.installed, "success");
      }
      await refreshInstalled();
    } catch (error) {
      toast.show(say(error), "error");
    }
    setDesktopBusy(false);
  };

  const handleGoToChat = () => {
    if (!app.channelId) return;
    const channelId = app.channelId;
    void localAppDesktop.openChat(orgId, channelId, app.threadId, () => {
      void navigate({
        to: "/org/$orgId/c/$channelId",
        params: { orgId, channelId },
        search: app.threadId ? { thread: app.threadId } : {},
      });
    });
  };

  const handleRemove = async () => {
    try {
      await remove.mutateAsync(app.id);
      if (hasDesktop) {
        await localAppDesktop.uninstall(orgId, app.id).catch(() => {});
      }
      toast.show(w.removed(app.name), "neutral");
      if (!standalone) {
        await navigate({ to: "/org/$orgId/apps", params: { orgId } });
      }
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  return (
    <div className={standalone ? "la-view la-view--window" : "la-view"}>
      <header className="la-bar">
        <div className="la-bar__left">
          {!standalone && (
            <Button size="sm" variant="ghost" icon="chevronLeft" asChild aria-label={w.back}>
              <Link to="/org/$orgId/apps" params={{ orgId }}>
                {w.back}
              </Link>
            </Button>
          )}
        </div>

        <div className="la-bar__center">
          {renaming ? (
            <form
              className="la-rename"
              onSubmit={(e) => {
                e.preventDefault();
                void commitRename();
              }}
            >
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setDraft(app.name);
                    setRenaming(false);
                  }
                }}
                aria-label={w.rename}
                disabled={update.isPending}
                autoFocus
              />
              <Button
                type="submit"
                size="sm"
                variant="default"
                iconOnly
                icon="check"
                loading={update.isPending}
                aria-label={w.saveName}
              />
            </form>
          ) : (
            <Popover
              label={t("localApps.view.switchVersion")}
              align="center"
              trigger={
                <button type="button" className="la-center-pill ac-iconline" data-testid="local-app-status-pill">
                  <Icon name="globe" size={16} />
                  <h1 className="la-bar__title">{app.name}</h1>
                  <span className="la-center-pill__sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="la-center-pill__vis">{visibilityLabel}</span>
                  <Icon name="chevronDown" size={14} />
                </button>
              }
            >
              <div className="la-status-pop">
                <div className="la-status-pop__chips">
                  {app.sample && (
                    <Chip icon="sparkle" tone="info">
                      {w.badges.sample}
                    </Chip>
                  )}
                  <Chip>{w.versions.revision(shownRev)}</Chip>
                  {app.pinnedRev !== null && (
                    <Chip icon="pin">
                      {w.badges.pinned} · v{app.pinnedRev}
                    </Chip>
                  )}
                </div>
                {app.versions.length > 1 && (
                  <Select
                    size="sm"
                    aria-label={w.versions.label}
                    value={String(shownRev)}
                    onValueChange={(value) => setSelectedRev(Number(value))}
                    options={app.versions.map((v) => ({
                      value: String(v.rev),
                      label:
                        v.rev === app.latestRev
                          ? `${w.versions.revision(v.rev)} · ${w.versions.latest}`
                          : w.versions.revision(v.rev),
                    }))}
                  />
                )}
                {connectorUses.length > 0 && (
                  <div className="la-connectors-pop">
                    <strong>{w.connectors.title}</strong>
                    <ul className="la-connectors-pop__list">
                      {connectorUses.map((entry) => (
                        <li key={entry}>
                          <code>{entry}</code>
                        </li>
                      ))}
                    </ul>
                    <p className="la-connectors-pop__note">{w.connectors.note}</p>
                  </div>
                )}
              </div>
            </Popover>
          )}
        </div>

        <div className="la-bar__right">
          {app.canChange && (app.versions.length > 1 || app.pinnedRev !== null) && (
            <Button
              type="button"
              size="sm"
              variant={isPinnedRev ? "default" : "ghost"}
              icon="pin"
              disabled={update.isPending}
              onClick={() => void togglePin()}
            >
              {isPinnedRev ? w.versions.unpin : w.versions.pin}
            </Button>
          )}

          {hasDesktop && (
            <Button
              type="button"
              size="sm"
              variant="default"
              icon="computer"
              loading={desktopBusy}
              disabled={desktopBusy}
              onClick={() => void handleDesktopToggle()}
            >
              {hasShortcut ? w.removeFromDesktop : w.addToDesktop}
            </Button>
          )}

          <Menu
            align="end"
            label={w.moreActions}
            trigger={
              <Button
                type="button"
                size="sm"
                variant="ghost"
                iconOnly
                icon="more"
                aria-label={w.moreActions}
                title={w.moreActions}
              />
            }
          >
            {!app.sample && app.canPublish && (
              <>
                <MenuItem icon="database" onSelect={() => openInspector("data")}>
                  {t("localApps.view.databaseUsers")}
                </MenuItem>
                <MenuItem icon="clock" onSelect={() => openInspector("releases")}>
                  {t("localApps.view.releasesRollback")}
                </MenuItem>
                <MenuItem icon="shield" onSelect={() => setShareOpen(true)}>
                  {t("localApps.view.securityCheck")}
                </MenuItem>
                <MenuItem icon="routines" onSelect={() => openInspector("diagnostics")}>
                  {t("localApps.view.bindingsRoutines")}
                </MenuItem>
                {isPublished && (
                  <MenuItem icon={isPaused ? "play" : "pause"} onSelect={() => void handleTogglePause()}>
                    {isPaused ? t("localApps.view.resumeSite") : t("localApps.view.pauseSite")}
                  </MenuItem>
                )}
                <MenuSeparator />
              </>
            )}

            {app.canChange && (
              <MenuItem icon="edit" onSelect={startRename}>
                {w.rename}
              </MenuItem>
            )}
            {!standalone && (
              <MenuItem icon="external" onSelect={() => void localAppDesktop.openWindow(orgId, app.id, app.name)}>
                {w.openWindow}
              </MenuItem>
            )}
            {hasDesktop && (
              <MenuItem icon="layers" disabled={desktopBusy} onSelect={() => void handleInstallToggle()}>
                {isInstalled ? w.uninstallApp : w.installApp}
              </MenuItem>
            )}
            {app.chatExists && app.channelId && (
              <MenuItem icon="message" onSelect={handleGoToChat}>
                {w.openChat}
              </MenuItem>
            )}
            {app.canChange && (
              <>
                <MenuSeparator />
                <MenuItem icon="trash" danger onSelect={() => void handleRemove()}>
                  {t("localApps.view.deleteApp")}
                </MenuItem>
              </>
            )}
          </Menu>

          {!app.sample && app.canPublish && (
            <Button type="button" size="sm" variant="primary" onClick={() => setShareOpen(true)}>
              {isPublished ? t("localApps.view.share") : t("localApps.view.publish")}
            </Button>
          )}
        </div>
      </header>

      {!app.sample && !app.sourceExists && (
        <div className="la-notice">
          <Alert tone="neutral" icon="info">
            {w.frame.sourceDeleted}
          </Alert>
        </div>
      )}

      <div className="la-workspace">
        <div className="la-stage">
          {docQuery.isLoading && (
            <div className="la-frame__state" aria-busy="true">
              <Spinner />
              <span>{w.frame.loading}</span>
            </div>
          )}
          {docQuery.isError && !doc && <ErrorState error={docQuery.error} onRetry={() => void docQuery.refetch()} />}
          {doc && (
            <LocalAppFrame
              key={`${orgId}/${appId}/${doc.rev}`}
              orgId={orgId}
              appId={appId}
              title={app.name}
              doc={doc}
            />
          )}
        </div>

        {inspectorOpen && (
          <Suspense fallback={null}>
            <LazyAppDataInspector
              open={inspectorOpen}
              orgId={orgId}
              app={app}
              initialTab={inspectorTab}
              onClose={() => setInspectorOpen(false)}
            />
          </Suspense>
        )}
      </div>

      {shareOpen && (
        <Suspense fallback={null}>
          <LazyAppShareDialog
            open={shareOpen}
            orgId={orgId}
            app={app}
            rev={shownRev}
            manifest={doc?.manifest}
            onClose={() => setShareOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
