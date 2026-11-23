import { isAppLocale } from "@dougbot/i18n/locale";
import { Button } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AuthShell } from "@/components/AuthLayout";
import { chooseLocale, detectedLocale, localePatch, locales, readLocaleState, rememberLocale } from "@/i18n";

/** Kept on this browser once answered: the question opens the onboarding once, never again. */
export const LANGUAGE_ASKED_KEY = "doug.onboarding.language";

/** Whether the onboarding still asks the language: never answered here, and never picked on sign-in either. */
export function asksLanguage(): boolean {
  try {
    if (localStorage.getItem(LANGUAGE_ASKED_KEY) === "1") return false;
  } catch {}
  const { stored } = readLocaleState();
  return !stored || stored === "auto";
}

/**
 * The onboarding's first question, before the workspace: the language, each by its own name, the one on screen
 * chosen (the browser's). A pick applies at once, so the question itself turns to it; Continuar keeps it on the
 * account and goes on.
 */
export function LanguageQuestion({ onDone }: { onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const [choice, setChoice] = useState(() => (isAppLocale(i18n.language) ? i18n.language : detectedLocale()));
  const done = () => {
    chooseLocale(choice, i18n, true);
    void api.account.updateMe(localePatch(choice)).catch(() => rememberLocale(choice, true));
    try {
      localStorage.setItem(LANGUAGE_ASKED_KEY, "1");
    } catch {}
    onDone();
  };
  return (
    <AuthShell languages={false}>
      <div className="auth__form">
        <div className="auth__bubble">
          <h1 className="auth__title">{t("shell.language")}</h1>
        </div>
        <div className="onb-lang" role="radiogroup" aria-label={t("shell.language")}>
          {locales.map((l) => (
            // biome-ignore lint/a11y/useSemanticElements: a choice button in a radio group
            <button
              key={l.code}
              type="button"
              role="radio"
              aria-checked={choice === l.code}
              lang={l.code}
              className="onb-lang__option"
              onClick={() => {
                setChoice(l.code);
                chooseLocale(l.code, i18n, true);
              }}
            >
              {l.label}
            </button>
          ))}
        </div>
        <Button variant="primary" size="lg" block onClick={done}>
          {t("common.continue")}
        </Button>
      </div>
    </AuthShell>
  );
}
