import { useAuthConfig } from "@dougbot/client";
import { Alert, Button, Card, Icon, Spinner } from "@dougbot/ui";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { requireUser } from "@/app/guards";
import "@/components/local-apps/local-apps.css";

interface AppsAuthorizeSearch {
  appId?: string;
  slug?: string;
  name?: string;
  returnUrl?: string;
  state?: string;
  challenge?: string;
  code_challenge?: string;
  auto?: string;
}

function isSafeCallbackUrl(raw: string | undefined, appsDomain?: string | null): URL | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) return null;
    if (!parsed.pathname.endsWith("/_doug/auth/callback")) return null;
    if (appsDomain?.trim()) {
      const domain = appsDomain
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/, "")
        .toLowerCase();
      const host = parsed.hostname.toLowerCase();
      const sameOrigin = typeof window !== "undefined" && parsed.origin === window.location.origin;
      if (!sameOrigin && host !== domain && !host.endsWith(`.${domain}`)) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * `/apps/authorize`: Teammate PKCE SSO handoff confirmation and workspace verification redirect
 * back to `/_doug/auth/callback` on the hosted app origin.
 */
export const Route = createFileRoute("/apps/authorize")({
  validateSearch: (search: Record<string, unknown>): AppsAuthorizeSearch => ({
    ...(typeof search.appId === "string" && search.appId ? { appId: search.appId.slice(0, 64) } : {}),
    ...(typeof search.slug === "string" && search.slug ? { slug: search.slug.slice(0, 64) } : {}),
    ...(typeof search.name === "string" && search.name ? { name: search.name.slice(0, 80) } : {}),
    ...(typeof search.returnUrl === "string" && search.returnUrl
      ? { returnUrl: search.returnUrl.slice(0, 512) }
      : typeof search.redirect_uri === "string" && search.redirect_uri
        ? { returnUrl: search.redirect_uri.slice(0, 512) }
        : {}),
    ...(typeof search.state === "string" && search.state ? { state: search.state.slice(0, 256) } : {}),
    ...(typeof search.challenge === "string" && search.challenge ? { challenge: search.challenge.slice(0, 256) } : {}),
    ...(typeof search.code_challenge === "string" && search.code_challenge
      ? { code_challenge: search.code_challenge.slice(0, 256) }
      : {}),
    ...(typeof search.auto === "string" ? { auto: search.auto } : {}),
  }),
  beforeLoad: async ({ context, location }) => {
    await requireUser(context, location.href);
  },
  component: AppsAuthorizePage,
});

function AppsAuthorizePage() {
  const { t } = useTranslation();
  const search = Route.useSearch();
  const authConfig = useAuthConfig().data;
  const [busy, setBusy] = useState(false);

  const effectiveChallenge = search.challenge ?? search.code_challenge;
  const safeCallback = search.returnUrl ? isSafeCallbackUrl(search.returnUrl, authConfig?.appsDomain) : null;
  const hasBadReturnUrl = Boolean(search.returnUrl && !safeCallback);
  const valid = Boolean(!hasBadReturnUrl && search.state && effectiveChallenge && (search.slug || search.appId));

  const proceed = useCallback(() => {
    if (!valid || !search.state || !effectiveChallenge) return;
    setBusy(true);
    const params = new URLSearchParams({
      state: search.state,
      challenge: effectiveChallenge,
      ...(search.appId ? { appId: search.appId } : {}),
      ...(search.slug ? { slug: search.slug } : {}),
    });
    window.location.assign(`/api/app/local-apps/sso?${params.toString()}`);
  }, [valid, effectiveChallenge, search.appId, search.slug, search.state]);

  useEffect(() => {
    if (valid && search.auto === "1") {
      proceed();
    }
  }, [valid, search.auto, proceed]);

  return (
    <main className="la-auth-page">
      <Card padded className="la-auth-card">
        <div className="la-auth-card__head">
          <span className="la-auth-card__icon">
            <Icon name="globe" size={20} />
          </span>
          <h1 className="la-auth-card__title">
            {search.name
              ? t("localApps.authorize.title", { name: search.name })
              : t("localApps.authorize.titleFallback")}
          </h1>
          <p className="la-auth-card__sub">{t("localApps.authorize.subtitle")}</p>
        </div>

        {!valid ? (
          <>
            <Alert tone="danger" icon="alert">
              {t("localApps.authorize.invalidRequest")}
            </Alert>
            <div className="la-auth-card__acts">
              <Button asChild variant="default">
                <Link to="/">{t("localApps.authorize.backHome")}</Link>
              </Button>
            </div>
          </>
        ) : busy ? (
          <div className="la-frame__state" aria-busy="true">
            <Spinner />
            <span>{t("localApps.authorize.redirecting")}</span>
          </div>
        ) : (
          <div className="la-auth-card__acts">
            <Button type="button" variant="primary" onClick={proceed}>
              {t("localApps.authorize.confirm")}
            </Button>
            <Button asChild variant="ghost">
              <Link to="/">{t("localApps.authorize.cancel")}</Link>
            </Button>
          </div>
        )}
      </Card>
    </main>
  );
}
