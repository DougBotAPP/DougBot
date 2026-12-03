import { authConfigQuery, instanceQuery, type Me, meQuery } from "@dougbot/client";
import { redirect } from "@tanstack/react-router";
import type { RouterContext } from "./router-context";

/** Route guard: the signed-in person, or a redirect to /login that comes back afterwards. */
export async function requireUser(context: RouterContext, href: string): Promise<Me> {
  const me = await context.queryClient.ensureQueryData(meQuery(context.api));
  if (!me) throw redirect({ to: "/login", search: { redirect: href } });
  return me;
}

/**
 * The signed-in person, sure to include `orgId` when they belong to it: the
 * cached list can predate a workspace just created or joined, so a miss asks
 * the server again before saying "you're not part of this organization".
 */
export async function requireUserIn(context: RouterContext, href: string, orgId: string): Promise<Me> {
  const me = await requireUser(context, href);
  if (me.organizations.some((o) => o.id === orgId)) return me;
  const fresh = await context.queryClient.fetchQuery({ ...meQuery(context.api), staleTime: 0 });
  if (!fresh) throw redirect({ to: "/login", search: { redirect: href } });
  return fresh;
}

/**
 * `/empresas`, the company request form: self-hosting's alone (ADR doug-0033). The server says where it shows
 * (`landingPage`, `landingPageOn`), and registers the form's routes only there.
 */
export async function showsCompanyRequests(context: RouterContext): Promise<boolean> {
  // The server decides (`landingPage`), the Cloud's public site included: it registers the form's routes only there.
  const config = await context.queryClient.ensureQueryData(authConfigQuery(context.api));
  return config.landingPage === true;
}

/**
 * `/terms`, `/privacy`, `/termos` and `/privacidade`: always DougBot's own documents (`own`), never another project's.
 * On DougBot's own servers (`instance.cloud`, dougbot.app) the default addresses `/terms` and `/privacy` are them, the
 * English ones, and the sign-in links pick the language (`legalLinkFor`). Any other server sends each to its own page
 * when `TERMS_URL` / `PRIVACY_URL` name one elsewhere; when the setting is this server's own `/termos` or
 * `/privacidade` (the default for a server that names its company, `LEGAL_COMPANY_NAME`) they are DougBot's documents
 * too; and with no page set, there is none (`none`), as before.
 */
export async function legalPage(context: RouterContext, kind: "terms" | "privacy"): Promise<"own" | "none"> {
  const [instance, config] = await Promise.all([
    context.queryClient.ensureQueryData(instanceQuery(context.api)),
    context.queryClient.ensureQueryData(authConfigQuery(context.api)),
  ]);
  const own = kind === "terms" ? config.termsUrl : config.privacyUrl;
  if (!own) return instance.cloud ? "own" : "none";
  const address = new URL(own, window.location.href);
  if (address.origin !== window.location.origin) throw redirect({ href: own });
  // DougBot's own servers serve their documents at the default addresses of both languages.
  if (instance.cloud) return "own";
  // This server's own address: DougBot's page where it is the default one (`/termos`, `/privacidade`). Any other path
  // here is this app's `/terms` or `/privacy` again, which would land back here, and is no page, as it always was.
  return address.pathname === (kind === "terms" ? "/termos" : "/privacidade") ? "own" : "none";
}
