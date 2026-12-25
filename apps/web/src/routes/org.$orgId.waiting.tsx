import { createFileRoute, Navigate } from "@tanstack/react-router";
import { useOrg } from "@/components/org-context";

/**
 * "Esperando você" (ADR 0172): that list is Revisão's Decisões (docs/adr/doug-0045-simple-mode.md, addendum
 * 2026-11-27), so an old link opens it there.
 */
export const Route = createFileRoute("/org/$orgId/waiting")({
  component: function Waiting() {
    const { org } = useOrg();
    return <Navigate to="/org/$orgId/review" params={{ orgId: org.id }} search={{ part: "decisions" }} replace />;
  },
});
