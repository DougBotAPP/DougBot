import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { legalPage } from "@/app/guards";

const LegalPage = lazy(() => import("@/pages/LegalPage").then((m) => ({ default: m.LegalPage })));
const NoLegalPage = lazy(() => import("@/pages/NoLegalPage").then((m) => ({ default: m.NoLegalPage })));

/**
 * The Terms of Use in English, public: DougBot's own document on a server that serves it (dougbot.app included), a server's
 * own address when `TERMS_URL` names one elsewhere (`legalPage`), else none. Never another project's contract.
 */
export const Route = createFileRoute("/terms")({
  loader: ({ context }) => legalPage(context, "terms"),
  component: function Terms() {
    return (
      <Suspense fallback={null}>
        {Route.useLoaderData() === "own" ? <LegalPage kind="terms" lang="en" /> : <NoLegalPage kind="terms" />}
      </Suspense>
    );
  },
});
