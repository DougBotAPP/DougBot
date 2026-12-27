import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { legalPage } from "@/app/guards";

const LegalPage = lazy(() => import("@/pages/LegalPage").then((m) => ({ default: m.LegalPage })));
const NoLegalPage = lazy(() => import("@/pages/NoLegalPage").then((m) => ({ default: m.NoLegalPage })));

/**
 * The Portuguese address of the Privacy Policy: DougBot's own document (`docs/legal/privacidade.pt-BR.md`) on a server that
 * serves it (dougbot.app included), or a server's own address when `PRIVACY_URL` names one elsewhere.
 */
export const Route = createFileRoute("/privacidade")({
  loader: ({ context }) => legalPage(context, "privacy"),
  component: function PrivacyPt() {
    return (
      <Suspense fallback={null}>
        {Route.useLoaderData() === "own" ? <LegalPage kind="privacy" lang="pt-BR" /> : <NoLegalPage kind="privacy" />}
      </Suspense>
    );
  },
});
