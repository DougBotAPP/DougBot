import { isValidSlug, useAuthConfig } from "@dougbot/client";
import { Alert, Button, Card, Icon, Spinner } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { appLiveUrl } from "@/components/local-apps/words";
import "@/components/local-apps/local-apps.css";

export interface AppsAuthorizeSearch {
  appId?: string;
  slug?: string;
  name?: string;
  returnUrl?: string;
  state?: string;
  challenge?: string;
  code_challenge?: string;
  auto?: string;
}

/**
 * `/apps/authorize`: Teammate PKCE SSO handoff confirmation and workspace verification redirect
 * back to `/_doug/auth/callback` on the hosted app origin.
 */
export function AppsAuthorizePage({ search }: { search: AppsAuthorizeSearch }) {
  const { t } = useTranslation();
  const authConfig = useAuthConfig().data;
  const [busy, setBusy] = useState(false);

  const effectiveChallenge = search.challenge ?? search.code_challenge;
  const slug = search.slug;
  const valid = Boolean(
    slug &&
      isValidSlug(slug) &&
      search.state &&
      effectiveChallenge &&
      (!search.returnUrl ||
        (authConfig &&
          search.returnUrl ===
            `${appLiveUrl(slug, authConfig.appsDomain, authConfig.appsHostPrefix)}/_doug/auth/callback`)),
  );

  const proceed = useCallback(() => {
    if (!valid || !search.state || !effectiveChallenge) return;
    setBusy(true);
    const params = new URLSearchParams({
      state: search.state,
      challenge: effectiveChallenge,
      ...(search.slug ? { slug: search.slug } : {}),
    });
    window.location.assign(`/api/app/local-apps/sso?${params.toString()}`);
  }, [valid, effectiveChallenge, search.slug, search.state]);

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
