import { Logo } from "@dougbot/ui/boot";
import { lazy, type ReactNode, Suspense, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { suggestBrowserLanguage } from "@/i18n";
import { useAfterBoot } from "@/lib/after-boot";
import "./auth.css";

const LazyAuthHorizon = lazy(() => import("@/components/AuthHorizon").then((m) => ({ default: m.AuthHorizon })));
const LazyLanguageSelect = lazy(() =>
  import("@/components/LanguageSelect").then((m) => ({ default: m.LanguageSelect })),
);

function AuthLanguageSelect() {
  const { i18n } = useTranslation();
  useEffect(() => {
    void suggestBrowserLanguage(i18n);
  }, [i18n]);
  return (
    <Suspense fallback={null}>
      <LazyLanguageSelect signedIn={false} align="end" />
    </Suspense>
  );
}

/**
 * Sign in, sign up and new password: one calm question at a time in a narrow
 * column, the logo on top, the language beside it (signed out: the next sign-in sends it) and the sky's horizon at
 * the bottom. `languages={false}` for a signed-in screen in that look, already in the person's language.
 */
export function AuthShell({ children, languages = true }: { children: ReactNode; languages?: boolean }) {
  const col = useRef<HTMLElement>(null);
  const horizonReady = useAfterBoot();
  return (
    <div className="auth">
      <div className="auth__drag" data-tauri-drag-region="deep" aria-hidden="true" />
      {horizonReady && (
        <Suspense fallback={null}>
          <LazyAuthHorizon clear={() => [col.current]} />
        </Suspense>
      )}
      <span className="auth__logo">
        <Logo size={24} />
      </span>
      {languages && (
        <span className="auth__lang">
          <AuthLanguageSelect />
        </span>
      )}
      <main className="auth__col" ref={col}>
        {children}
      </main>
    </div>
  );
}

/** Centered card of the invitation and onboarding pages. */
export function CenteredLayout({ narrow, children }: { narrow?: boolean; children: ReactNode }) {
  return (
    <div className="center">
      <Logo size={24} />
      <main className={narrow ? "center__card center__card--narrow" : "center__card"}>{children}</main>
    </div>
  );
}
