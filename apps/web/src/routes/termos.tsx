import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { legalPage } from "@/app/guards";

const LegalPage = lazy(() => import("@/pages/LegalPage").then((m) => ({ default: m.LegalPage })));
const NoLegalPage = lazy(() => import("@/pages/NoLegalPage").then((m) => ({ default: m.NoLegalPage })));

/**
 * The Portuguese address of the Terms of Use: DougBot's own document (`docs/legal/termos.pt-BR.md`) on a server that
 * serves it (dougbot.app included), or a server's own address when `TERMS_URL` names one elsewhere.
 */
export const Route = createFileRoute("/termos")({
  loader: ({ context }) => legalPage(context, "terms"),
  component: function TermsPt() {
    return (
      <Suspense fallback={null}>
        {Route.useLoaderData() === "own" ? <LegalPage kind="terms" lang="pt-BR" /> : <NoLegalPage kind="terms" />}
      </Suspense>
    );
  },
});
