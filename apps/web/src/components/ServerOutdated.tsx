import { instanceQuery, type ServerUpdate, type ServerUpdateNotice } from "@dougbot/client";
import { hiddenKey, latestLabel, versionLabel } from "@dougbot/client/lib/server-outdated";
import { Button, codeAndBold, Dialog, DialogBody, DialogFooter, GroupHeading, Icon, Spinner } from "@dougbot/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { CommandBlock } from "./machine-bits";
import { ServerUpdateDialog, updaterCommand, useServerUpdateFlow } from "./ServerUpdate";

/**
 * A newer DougBot server is out (docs/adr/doug-0071-outdated-server-notice.md): a line on top of the work area for
 * whoever owns or configures a workspace here, until the server is updated. When the machine's updater is live
 * (docs/adr/doug-0063-update-from-the-app.md), offers one-click update confirmation, live progress, error/success
 * feedback and automatic reconnection — matching Android; otherwise "Como atualizar" opens the command and guide.
 * Hidden, it stays hidden until the page loads again (in memory only, so it can't be hidden for good).
 */
export function ServerOutdatedBanner({ reload }: { reload?: () => void } = {}) {
  const notice = useOrg().me.updateAvailable ?? null;
  const flow = useServerUpdateFlow(reload ? { reload } : {});
  const hasOneClick =
    flow.canOneClick ||
    flow.busy ||
    flow.phase === "done" ||
    (flow.phase === "failed" && Boolean(flow.update?.updater));
  if (!notice && !hasOneClick) return null;
  return <Outdated notice={notice} reload={flow.reload} flow={flow} />;
}

/** The newer versions hidden since the page loaded: the next load shows them again. */
const hiddenNow = new Set<string>();

/** Test hook: clear in-memory hidden notices between tests. */
export function resetOutdatedHidden() {
  hiddenNow.clear();
}

type ServerUpdateFlow = ReturnType<typeof useServerUpdateFlow>;

export function Outdated({
  notice,
  reload = () => window.location.reload(),
  flow,
}: {
  notice?: ServerUpdateNotice | null;
  reload?: () => void;
  flow?: ServerUpdateFlow;
}) {
  if (flow) return <OutdatedView notice={notice} reload={reload} flow={flow} />;
  return <OutdatedWithFlow notice={notice} reload={reload} />;
}

function OutdatedWithFlow({ notice, reload }: { notice?: ServerUpdateNotice | null; reload: () => void }) {
  const flow = useServerUpdateFlow({ reload });
  return <OutdatedView notice={notice} reload={reload} flow={flow} />;
}

function OutdatedView({
  notice,
  reload,
  flow,
}: {
  notice?: ServerUpdateNotice | null;
  reload: () => void;
  flow: ServerUpdateFlow;
}) {
  const { t, i18n } = useTranslation();
  const key = notice
    ? hiddenKey(notice)
    : flow.update?.latest
      ? `doug.serverOutdated.hidden.${flow.update.latest}`
      : "";
  const [hiddenFor, setHiddenFor] = useState<string | null>(() => (key && hiddenNow.has(key) ? key : null));
  const [open, setOpen] = useState(false);

  const { update, phase, busy, canOneClick } = flow;
  const oneClickMode = canOneClick || busy || phase === "done" || (phase === "failed" && Boolean(update?.updater));
  const hidden = Boolean(key && (hiddenFor === key || hiddenNow.has(key)));

  // Never hide active progress or a freshly completed update; dismissing only applies while idle or failed.
  if (hidden && !busy && phase !== "done") return null;
  if (!notice && !oneClickMode) return null;

  const hide = () => {
    if (phase === "done") {
      flow.dismissCompleted();
    }
    if (key) {
      hiddenNow.add(key);
      setHiddenFor(key);
    }
  };

  const version = notice ? latestLabel(notice, i18n.language) : (update?.latest?.slice(0, 7) ?? "");

  if (oneClickMode) {
    const statusText =
      phase === "reconnecting"
        ? t("channel.serverReconnecting")
        : phase === "updating"
          ? t("serverUpdate.updating")
          : phase === "requested"
            ? t("serverUpdate.requested")
            : null;
    const isDone = phase === "done";
    const isFailed = phase === "failed";
    return (
      <section className="outages" aria-label={t("serverOutdated.label")}>
        <div
          className="outage hold-banner server-outdated"
          data-state={phase}
          role={isFailed ? "alert" : "status"}
          aria-live="polite"
        >
          {busy ? (
            <Spinner size={16} className="outage__icon" />
          ) : (
            <Icon name={isDone ? "check" : isFailed ? "alert" : "update"} size={20} className="outage__icon" />
          )}
          <span className="outage__text">
            {statusText ? (
              <>
                <b className="server-outdated__title">{statusText}</b>
                <b className="server-outdated__short" aria-hidden="true">
                  {t("common.refreshing")}
                </b>
              </>
            ) : isDone ? (
              <>
                <b className="server-outdated__title">{t("serverUpdate.done")}</b>
                <b className="server-outdated__short" aria-hidden="true">
                  {t("serverUpdate.done")}
                </b>
              </>
            ) : isFailed ? (
              <>
                <b className="server-outdated__title">{t("serverUpdate.failed")}</b>
                <b className="server-outdated__short" aria-hidden="true">
                  {t("serverOutdated.label")}
                </b>
              </>
            ) : (
              <>
                <b className="server-outdated__title">{t("serverOutdated.title", { version })}</b>
                <b className="server-outdated__short" aria-hidden="true">
                  {t("serverOutdated.label")}
                </b>
                <span>{t("serverOutdated.sub")}</span>
              </>
            )}
          </span>
          <span className="outage__acts">
            {isDone ? (
              <Button size="sm" variant="primary" icon="refresh" onClick={reload}>
                {t("common.reload")}
              </Button>
            ) : busy ? (
              <Button size="sm" onClick={() => setOpen(true)}>
                {t("serverUpdate.label")}
              </Button>
            ) : (
              <Button size="sm" variant="primary" icon="update" onClick={() => setOpen(true)}>
                {isFailed ? t("common.retry") : t("serverUpdate.label")}
              </Button>
            )}
          </span>
          {!busy && (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="close"
              className="outage__close"
              aria-label={t("serverOutdated.hide")}
              onClick={hide}
            />
          )}
        </div>
        {open && update && (
          <ServerUpdateDialog
            open={open}
            onClose={() => setOpen(false)}
            update={update}
            notice={notice}
            reload={reload}
          />
        )}
      </section>
    );
  }

  if (!notice) return null;

  return (
    <section className="outages" aria-label={t("serverOutdated.label")}>
      <div className="outage hold-banner server-outdated" role="status">
        <Icon name="update" size={20} className="outage__icon" />
        <span className="outage__text">
          <b className="server-outdated__title">{t("serverOutdated.title", { version })}</b>
          <b className="server-outdated__short" aria-hidden="true">
            {t("serverOutdated.label")}
          </b>
          <span>{t("serverOutdated.sub")}</span>
        </span>
        <span className="outage__acts">
          <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
            {t("serverOutdated.howTo")}
          </Button>
        </span>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="close"
          className="outage__close"
          aria-label={t("serverOutdated.hide")}
          onClick={hide}
        />
      </div>
      {open && <HowToUpdate notice={notice} serverUpdate={update} onClose={() => setOpen(false)} />}
    </section>
  );
}

function HowToUpdate({
  notice,
  serverUpdate,
  onClose,
}: {
  notice: ServerUpdateNotice;
  serverUpdate?: ServerUpdate | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const instance = useQuery(instanceQuery(useApi())).data;
  const current = versionLabel(notice.current);
  const showSetup = Boolean(serverUpdate && !serverUpdate.updater && serverUpdate.available);
  const setupCommand = updaterCommand(instance?.url ?? (typeof window === "undefined" ? null : window.location.origin));
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("serverOutdated.dialogTitle")}
      subtitle={
        current
          ? t("serverOutdated.fromTo", { from: current, to: latestLabel(notice, i18n.language) })
          : latestLabel(notice, i18n.language)
      }
      description={codeAndBold(t(notice.howTo.pinned ? "serverOutdated.runPinned" : "serverOutdated.run"))}
      closeLabel={t("common.close")}
      width={480}
    >
      <DialogBody className="server-update">
        <CommandBlock command={notice.howTo.command} labelled />
        <p>{t("serverOutdated.kept")}</p>
        {showSetup && (
          <section className="server-update__setup">
            <p>{t("serverUpdate.setup")}</p>
            <CommandBlock command={setupCommand} labelled />
          </section>
        )}
        {notice.notes.length > 0 && (
          <section className="server-update__changes">
            <GroupHeading title={t("serverOutdated.news")} level={3} />
            <ul>
              {notice.notes.map((line, i) => (
                // Commit subjects repeat across merges at times: the place keeps the key unique.
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list read once
                <li key={i}>{line}</li>
              ))}
            </ul>
          </section>
        )}
      </DialogBody>
      <DialogFooter>
        {notice.howTo.guideUrl && (
          <Button asChild>
            <a href={notice.howTo.guideUrl} target="_blank" rel="noreferrer">
              {t("serverOutdated.guide")}
            </a>
          </Button>
        )}
        <Button type="button" variant="primary" onClick={onClose}>
          {t("common.close")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
