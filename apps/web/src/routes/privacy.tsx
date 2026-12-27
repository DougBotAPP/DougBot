import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { legalPage } from "@/app/guards";

const LegalPage = lazy(() => import("@/pages/LegalPage").then((m) => ({ default: m.LegalPage })));
const NoLegalPage = lazy(() => import("@/pages/NoLegalPage").then((m) => ({ default: m.NoLegalPage })));

/**
 * The Privacy Policy in English, public: DougBot's own document on a server that serves it (dougbot.app included), a server's
 * own address when `PRIVACY_URL` names one elsewhere (`legalPage`), else none. Never another project's contract.
 */
export const Route = createFileRoute("/privacy")({
  loader: ({ context }) => legalPage(context, "privacy"),
  component: function Privacy() {
    return (
      <Suspense fallback={null}>
        {Route.useLoaderData() === "own" ? <LegalPage kind="privacy" lang="en" /> : <NoLegalPage kind="privacy" />}
      </Suspense>
    );
  },
});
