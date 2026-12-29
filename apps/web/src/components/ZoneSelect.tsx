import { useSettings } from "@dougbot/client";
import { browserTimezone, isTimeZone, zoneDisplayName } from "@dougbot/client/lib/routines";
import { TimezoneSelect } from "@dougbot/ui";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";

/**
 * Every place a time zone is chosen: our `TimezoneSelect` with the friendly
 * names and "Sugeridos" (my browser's zone, the workspace's, the people's,
 * UTC). Never a free-text field.
 */
export function ZoneSelect({
  value,
  onChange,
  id,
  disabled,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (zone: string) => void;
  id?: string;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  const { org } = useOrg();
  const settings = useSettings(org.id);
  const dir = useDirectory(org.id);
  const orgZone = settings.data?.timezone;
  const people = dir.members.map((m) => m.timezone).join(",");
  // Another device can suggest a zone this runtime cannot display.
  const suggested = useMemo(
    () => [...new Set([browserTimezone() ?? "", orgZone ?? "", ...people.split(","), "UTC"])].filter(isTimeZone),
    [orgZone, people],
  );
  return (
    <ZonePicker
      value={value}
      onChange={onChange}
      id={id}
      disabled={disabled}
      aria-label={ariaLabel}
      suggested={suggested}
    />
  );
}

/** The selector itself, outside a workspace (onboarding): the caller gives the suggestions. */
export function ZonePicker({
  value,
  onChange,
  id,
  disabled,
  suggested,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (zone: string) => void;
  id?: string;
  disabled?: boolean;
  suggested: string[];
  "aria-label"?: string;
}) {
  const { t, i18n } = useTranslation();
  const { language } = i18n;
  const nameOf = useCallback((z: string) => zoneDisplayName(z, language), [language]);
  return (
    <TimezoneSelect
      value={value}
      onChange={onChange}
      id={id}
      disabled={disabled}
      aria-label={ariaLabel}
      nameOf={nameOf}
      suggested={suggested}
      labels={{
        search: t("timezone.search"),
        searchPlaceholder: t("timezone.searchPlaceholder"),
        noResults: t("timezone.noResults"),
        list: t("timezone.list"),
        groups: {
          suggested: t("timezone.group.suggested"),
          America: t("timezone.group.America"),
          Europe: t("timezone.group.Europe"),
          Africa: t("timezone.group.Africa"),
          Asia: t("timezone.group.Asia"),
          Oceania: t("timezone.group.Oceania"),
          Antarctica: t("timezone.group.Antarctica"),
          Other: t("timezone.group.Other"),
        },
      }}
    />
  );
}
