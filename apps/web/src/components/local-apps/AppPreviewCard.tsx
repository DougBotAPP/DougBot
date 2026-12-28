import { type LocalApp, useAuthConfig, useLocalApp, useLocalAppDocument } from "@dougbot/client";
import { Button, Chip, type ChipTone, Icon, Spinner } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNearScreen } from "@/components/blocks/near-screen";
import { LocalAppFrame } from "./LocalAppFrame";
import { appLiveUrl } from "./words";
import "./local-apps.css";

const LazyAppShareDialog = lazy(() => import("./AppShareDialog").then((m) => ({ default: m.AppShareDialog })));

export type AppBuildStep = "create_app" | "write_app" | "edit_app";

/**
 * Active building state shown inline in chat while an agent runs `create_app`, `write_app`, or `edit_app`.
 */
export function AppBuildingCard({ name, step = "write_app" }: { name: string; step?: AppBuildStep }) {
  const { t } = useTranslation();
  const stepText =
    step === "create_app"
      ? t("localApps.card.buildingStepCreate")
      : step === "edit_app"
        ? t("localApps.card.buildingStepEdit")
        : t("localApps.card.buildingStepWrite");

  return (
    <div className="la-preview-card la-preview-card--building" role="status" aria-busy="true">
      <div className="la-preview-card__bar">
        <span className="la-preview-card__brand">
          <Icon name="globe" size={16} />
          <span className="la-preview-card__kind">{t("localApps.card.label")}</span>
        </span>
        <span className="la-preview-card__title">{name}</span>
      </div>
      <div className="la-preview-card__building-body ac-iconline">
        <Spinner />
        <div className="la-preview-card__building-text">
          <strong>{t("localApps.card.building", { name })}</strong>
          <span>{stepText}</span>
        </div>
      </div>
    </div>
  );
}

function appStatusBadge(t: TFunction, app: LocalApp): { label: string; tone: ChipTone } {
  const site = app.site;
  if (!site?.currentReleaseId) {
    return { label: t("localApps.card.draft"), tone: "neutral" };
  }
  if (site.pausedAt) {
    return { label: t("localApps.card.pausedStatus"), tone: "waiting" };
  }
  if (site.currentRelease && app.latestRev > site.currentRelease.rev) {
    return { label: t("localApps.card.draftReady", { rev: app.latestRev }), tone: "info" };
  }
  if (site.visibility === "public" && site.slug) {
    return { label: t("localApps.card.publicStatus", { slug: site.slug }), tone: "done" };
  }
  if (site.visibility === "invited") {
    return { label: t("localApps.card.invitedStatus"), tone: "info" };
  }
  return { label: t("localApps.card.workspaceStatus"), tone: "done" };
}

/**
 * Inline interactive DougBot App preview card rendered inside chat messages.
 * Auto-runs near the viewport via `useNearScreen` (no click-to-run gate) and lets the user publish via `AppShareDialog`.
 */
export function AppPreviewCard({
  orgId,
  appId,
  title,
  buildingStep,
}: {
  orgId: string;
  appId: string;
  title?: string;
  buildingStep?: AppBuildStep;
}) {
  const { t } = useTranslation();
  const auth = useAuthConfig().data;
  const { ref, near } = useNearScreen<HTMLDivElement>();
  const [shareOpen, setShareOpen] = useState(false);

  const appQuery = useLocalApp(orgId, appId, !buildingStep);
  const docQuery = useLocalAppDocument(orgId, appId, appQuery.data?.latestRev, !buildingStep && near);

  if (buildingStep) {
    return <AppBuildingCard name={title ?? t("localApps.card.label")} step={buildingStep} />;
  }

  const app = appQuery.data;
  const doc = docQuery.data;
  const displayName = app?.name ?? title ?? t("localApps.card.label");
  const status = app ? appStatusBadge(t, app) : null;
  const site = app?.site ?? null;
  const isPublished = Boolean(site?.currentReleaseId);
  const hasNewerDraft = Boolean(app && site?.currentRelease && app.latestRev > site.currentRelease.rev);
  const canPublish = app?.canPublish === true && auth?.appsHosting !== false;
  const showLive = isPublished && (!canPublish || !hasNewerDraft);

  const handlePrimaryAction = () => {
    if (showLive && site?.slug) {
      window.open(appLiveUrl(site.slug, auth?.appsDomain, auth?.appsHostPrefix), "_blank", "noopener");
      return;
    }
    setShareOpen(true);
  };

  return (
    <div ref={ref} className="la-preview-card" data-testid={`app-preview-card-${appId}`}>
      <div className="la-preview-card__bar">
        <div className="la-preview-card__lead">
          <span className="la-preview-card__brand">
            <Icon name="globe" size={16} />
            <span className="la-preview-card__kind">{t("localApps.card.label")}</span>
          </span>
          <span className="la-preview-card__title">{displayName}</span>
          {status && <Chip tone={status.tone}>{status.label}</Chip>}
        </div>

        <div className="la-preview-card__acts">
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="expand"
            asChild
            aria-label={t("localApps.card.expand")}
            title={t("localApps.card.expand")}
          >
            <Link to="/org/$orgId/apps/$appId" params={{ orgId, appId }} />
          </Button>

          {app && (canPublish || isPublished) && (
            <Button
              type="button"
              size="sm"
              variant={showLive ? "default" : "primary"}
              disabled={!showLive && doc?.rev !== app.latestRev}
              onClick={handlePrimaryAction}
            >
              {showLive
                ? t("localApps.card.openLive")
                : hasNewerDraft
                  ? t("localApps.card.publishVersion", { rev: app.latestRev })
                  : t("localApps.card.publish")}
            </Button>
          )}
        </div>
      </div>

      <div className="la-preview-card__stage">
        {!near || appQuery.isLoading || docQuery.isLoading ? (
          <div className="la-frame__state" aria-busy="true">
            <Spinner />
            <span>{t("localApps.frame.loading")}</span>
          </div>
        ) : doc ? (
          <LocalAppFrame
            key={`${orgId}/${appId}/${doc.rev}`}
            orgId={orgId}
            appId={appId}
            title={displayName}
            doc={doc}
          />
        ) : (
          <div className="la-frame__state">
            <span>{t("localApps.frame.failed")}</span>
          </div>
        )}
      </div>

      {app && shareOpen && (
        <Suspense fallback={null}>
          <LazyAppShareDialog
            open={shareOpen}
            orgId={orgId}
            app={app}
            rev={doc?.rev ?? app.activeRev}
            manifest={doc?.manifest}
            onClose={() => setShareOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
