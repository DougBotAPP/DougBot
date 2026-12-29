import type { SendLocale } from "@dougbot/client/lib/locale-sync";
import { type AppLocale, isAppLocale } from "@dougbot/i18n/locale";
import { Select } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { chooseLocale, detectedLocale, locales, readLocaleState } from "@/i18n";

/**
 * The language picker: each language by its own name, the one in use chosen. Someone who never picked sees the
 * language on screen chosen (the landing's cookie can differ from the browser's) and keeps following it (ADR 0122); a pick applies at once and stays on this browser;
 * `send` tells the server when signed in.
 */
export function LanguageSelect({
  signedIn,
  send,
  id,
  size = "sm",
  align,
}: {
  signedIn: boolean;
  send?: SendLocale;
  id?: string;
  size?: "sm" | "md";
  align?: "start" | "end";
}) {
  const { t, i18n } = useTranslation();
  const [picked, setChoice] = useState<AppLocale | null>(null);
  const { stored } = readLocaleState();
  const choice =
    picked ?? (stored && stored !== "auto" ? stored : isAppLocale(i18n.language) ? i18n.language : detectedLocale());
  return (
    <Select
      id={id}
      size={size}
      align={align}
      aria-label={t("shell.language")}
      value={choice}
      onValueChange={(v) => {
        setChoice(v);
        chooseLocale(v, i18n, signedIn, send);
      }}
      options={locales.map((l) => ({ value: l.code, label: l.label }))}
    />
  );
}
