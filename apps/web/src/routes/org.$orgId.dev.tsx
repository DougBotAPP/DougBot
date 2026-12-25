import { createFileRoute } from "@tanstack/react-router";
import { type DevView, devViewOf } from "@/components/dev/place";
import { DevPage } from "@/pages/DevPage";

/**
 * DEV (docs/adr/doug-0217-dev-area.md): `?m=` the mission on screen (with none, a new
 * request, open; the latest one for who may not ask), `?view=` what stands beside its conversation.
 */
export const Route = createFileRoute("/org/$orgId/dev")({
  validateSearch: (search: Record<string, unknown>): { m?: string; view?: DevView } => ({
    ...(typeof search.m === "string" && search.m ? { m: search.m } : {}),
    ...(devViewOf(search.view) ? { view: devViewOf(search.view) } : {}),
  }),
  component: DevPage,
});
