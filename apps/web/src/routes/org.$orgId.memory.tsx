import { createFileRoute } from "@tanstack/react-router";
import { MemoryNotesPage, type MemoryOpen } from "@/pages/MemoryNotesPage";

/**
 * Memória: the team's notes and what each agent learned (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26).
 */
export const Route = createFileRoute("/org/$orgId/memory")({
  validateSearch: (search: Record<string, unknown>): MemoryOpen => ({
    ...(typeof search.note === "string" ? { note: search.note } : {}),
    ...(typeof search.agent === "string" ? { agent: search.agent } : {}),
    ...(search.new === true || search.new === "1" ? { new: true } : {}),
  }),
  component: function Page() {
    return <MemoryNotesPage open={Route.useSearch()} />;
  },
});
