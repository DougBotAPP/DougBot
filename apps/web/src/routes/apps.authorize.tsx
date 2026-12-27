import { createFileRoute } from "@tanstack/react-router";
import { requireUser } from "@/app/guards";
import { AppsAuthorizePage, type AppsAuthorizeSearch } from "@/pages/AppsAuthorizePage";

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
  component: function AppsAuthorize() {
    return <AppsAuthorizePage search={Route.useSearch()} />;
  },
});
