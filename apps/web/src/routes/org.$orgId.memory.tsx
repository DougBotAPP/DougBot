import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { MemoriesPage } from "@/pages/MemoriesPage";

/** Memória (docs/adr/doug-0055-redesign-vidro.md): what every agent learned, a tile of Ferramentas. */
export const Route = createFileRoute("/org/$orgId/memory")({
  component: () => (
    <Main>
      <MemoriesPage />
    </Main>
  ),
});
