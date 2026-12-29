import { useDougCentral, useUpdateDougCentralPrefs } from "@dougbot/client";
import { dougCentralCounts } from "@dougbot/client/lib/doug-central-view";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogBody, DialogFooter, DougTileLogo, Icon } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import "./entry.css";

/** Closed with × or Esc: not asked again in this tab, but not a "no" either (only "Agora não" is). */
const SKIPPED_KEY = "dougbot:doug-central-offer-skipped";

/** Cached dismissal for this tab, reset automatically whenever `sessionStorage` is empty or cleared. */
let skippedInTab = false;

function skippedThisSession(): boolean {
  try {
    if (sessionStorage.length === 0) {
      skippedInTab = false;
      return false;
    }
    if (skippedInTab) return true;
    const skipped = sessionStorage.getItem(SKIPPED_KEY) === "1";
    if (skipped) skippedInTab = true;
    return skipped;
  } catch {
    return false;
  }
}

function markOfferSkipped(): void {
  try {
    if (skippedInTab && sessionStorage.length > 0) return;
    sessionStorage.setItem(SKIPPED_KEY, "1");
    skippedInTab = true;
  } catch {}
}

/**
 * The offer (docs/adr/doug-0212-doug-central.md §8): once the person works in two or more workspaces, their Dougs side
 * by side in their colors, what waits on them now, and two answers. "Ativar Doug Central" turns it on and opens it;
 * "Agora não" is a no the server keeps, so no device asks again.
 */
export function DougCentralOffer({
  workspaces,
  variant,
  onClose,
}: {
  workspaces: number;
  /** `dialog` over the workspace when the app opens; `card` on Doug Central's own page while it's off. */
  variant: "dialog" | "card";
  onClose?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const overview = useDougCentral({ refetchInterval: false });
  const prefs = useUpdateDougCentralPrefs();
  const navigate = useNavigate();
  const toast = useToast();
  const counts = useMemo(() => dougCentralCounts(overview.data), [overview.data]);
  const working = useMemo(
    () => overview.data?.workspaces.reduce((n, w) => n + w.activity.working, 0) ?? 0,
    [overview.data],
  );
  const colors = useMemo(() => (overview.data?.workspaces ?? []).slice(0, 6), [overview.data]);
  const answer = (patch: { enabled: true } | { offerDismissed: true }) =>
    prefs.mutate(patch, {
      onSuccess: () => {
        onClose?.();
        if ("enabled" in patch) void navigate({ to: "/central" });
      },
      onError: (error) => toast.show(errorText(t, error, i18n.language) || t("dougCentral.offer.failed"), "error"),
    });
  const body = (
    <div className="dgc-offer__in">
      <div className="dgc-offer__marks" aria-hidden="true">
        {colors.map((w) => (
          <DougTileLogo key={w.orgId} color={w.color} size={40} />
        ))}
      </div>
      <p className="dgc-offer__body">{t("dougCentral.offer.body", { count: workspaces })}</p>
      {overview.data && (counts.decisions > 0 || working > 0) && (
        <ul className="dgc-offer__facts">
          {counts.decisions > 0 && <li>{t("dougCentral.pending", { count: counts.decisions })}</li>}
          {working > 0 && <li>{t("dougCentral.working", { count: working })}</li>}
        </ul>
      )}
      <p className="dgc-notice dgc-notice--quiet">
        <Icon name="lock" size={16} />
        <span>{t("dougCentral.offer.privacy")}</span>
      </p>
    </div>
  );
  const actions = (
    <>
      <Button disabled={prefs.isPending} onClick={() => answer({ offerDismissed: true })}>
        {t("dougCentral.offer.notNow")}
      </Button>
      <Button
        variant="primary"
        icon="tiles"
        loading={prefs.isPending}
        disabled={prefs.isPending}
        onClick={() => answer({ enabled: true })}
      >
        {t("dougCentral.offer.enable")}
      </Button>
    </>
  );
  if (variant === "card")
    return (
      <section className="dgc-offer dgc-offer--card vd-card" aria-labelledby="dgc-offer-title">
        <h2 id="dgc-offer-title" className="dgc-offer__title">
          {t("dougCentral.offer.title")}
        </h2>
        {body}
        <div className="dgc-offer__acts">{actions}</div>
      </section>
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        markOfferSkipped();
        onClose?.();
      }}
      title={t("dougCentral.offer.title")}
      closeLabel={t("dougCentral.offer.close")}
      width={480}
      className="dgc-sheet dgc-offer"
    >
      <DialogBody>{body}</DialogBody>
      <DialogFooter>{actions}</DialogFooter>
    </Dialog>
  );
}

/**
 * The offer over the workspace: shown once the server says to offer it (`GET /me`'s `dougCentral.shouldOffer`), not in
 * a tab where it was closed, and gone for good once answered.
 */
export function DougCentralOfferHost({ workspaces }: { workspaces: number }) {
  const [open, setOpen] = useState(() => !skippedThisSession());
  if (!open) return null;
  return <DougCentralOffer variant="dialog" workspaces={workspaces} onClose={() => setOpen(false)} />;
}
