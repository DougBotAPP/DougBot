import { useChannels, useDms, useSetStart, useUpdateDougCentralPrefs } from "@dougbot/client";
import { DOUG_CENTRAL_MIN_WORKSPACES } from "@dougbot/client/lib/doug-central";
import { centralWorkspaces } from "@dougbot/client/lib/doug-central-view";
import { Select } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "../org-context";

/** The choice that opens the app in Doug Central (docs/adr/doug-0212-doug-central.md §8), apart from a workspace's. */
const CENTRAL = "doug-central";

/**
 * "Ao abrir o app" (ADR 0108): what opens when the app starts here, for this person. It moved from Início to Ajustes ›
 * Sua conta with the redesign (docs/adr/doug-0055-redesign-vidro.md), each person's own choice beside their other
 * ones; the choice and where it is kept are the same. With two or more workspaces, Doug Central is one more choice: the
 * person's across workspaces (`startHere`), which turns Doug Central on if it was off; any other choice opens a
 * workspace again.
 */
export function StartChoice() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const channels = useChannels(org.id);
  const dms = useDms(org.id);
  const set = useSetStart(org.id);
  const central = useUpdateDougCentralPrefs();
  const prefs = me.dougCentral;
  const offersCentral = Boolean(prefs) && centralWorkspaces(me).length >= DOUG_CENTRAL_MIN_WORKSPACES;
  const inCentral = Boolean(prefs?.enabled && prefs.startHere);
  const dmIds = new Set((dms.data ?? []).map((d) => d.channelId));
  const options = [
    ...(offersCentral ? [{ value: CENTRAL, label: t("dougCentral.title"), hint: t("dougCentral.start.hint") }] : []),
    { value: "home", label: t("home.start.home") },
    { value: "last", label: t("home.start.last") },
    ...(channels.data ?? [])
      .filter((c) => c.isMember && !dmIds.has(c.id))
      .map((c) => ({ value: `c:${c.id}`, label: `#${c.name}`, group: t("home.start.channels") })),
  ];
  const start = org.start;
  const chosen =
    offersCentral && inCentral ? CENTRAL : start?.page === "channel" ? `c:${start.channelId}` : (start?.page ?? "home");
  // A channel I'm no longer in opens Início: the choice says so.
  const value = options.some((o) => o.value === chosen) ? chosen : "home";
  return (
    <Select
      size="sm"
      align="end"
      aria-label={t("home.start.label")}
      value={value}
      options={options}
      onValueChange={(v) => {
        if (v === CENTRAL) {
          central.mutate({ startHere: true, ...(prefs?.enabled ? {} : { enabled: true }) });
          return;
        }
        if (inCentral) central.mutate({ startHere: false });
        set.mutate(
          v.startsWith("c:")
            ? { page: "channel", channelId: v.slice(2) }
            : { page: v === "last" ? "last" : "home", channelId: null },
        );
      }}
    />
  );
}
