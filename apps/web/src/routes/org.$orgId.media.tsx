import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import type { MediaMake } from "@/components/artifacts/ImageLightbox";
import { Main } from "@/components/Main";
import { MediaPage } from "@/pages/MediaPage";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Mídia (ADR doug-0011): images and videos from the workspace's credits; `?topup=<id>` is a top-up coming back,
 * `?ref=<Drive file>&refKind=image|video` a generation brought from the chat as the next one's reference, and
 * `&make=vary|edit|video` what the viewer asked of it (the same prompt again, a change in words, a clip from it).
 */
export const Route = createFileRoute("/org/$orgId/media")({
  loader: ({ context: { queryClient, api }, params: { orgId }, cause }) => {
    const media = api.media;
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined || !media) return;
    if (media.overview) {
      void queryClient.prefetchQuery({
        queryKey: ["org", orgId, "media", "overview"] as const,
        queryFn: () => media.overview(orgId),
        staleTime: 15_000,
      });
    }
    if (media.generations) {
      void queryClient.prefetchQuery({
        queryKey: ["org", orgId, "media", "generations", true] as const,
        queryFn: () => media.generations(orgId, true),
        staleTime: 15_000,
      });
    }
  },
  validateSearch: (
    search: Record<string, unknown>,
  ): { topup?: string; ref?: string; refKind?: "image" | "video"; make?: MediaMake } => ({
    ...(typeof search.topup === "string" && /^tp_[a-f0-9]{16}$/.test(search.topup) ? { topup: search.topup } : {}),
    ...(typeof search.ref === "string" && UUID.test(search.ref) ? { ref: search.ref } : {}),
    ...(search.refKind === "image" || search.refKind === "video" ? { refKind: search.refKind } : {}),
    ...(search.make === "vary" || search.make === "edit" || search.make === "video" ? { make: search.make } : {}),
  }),
  component: () => (
    <Main>
      <MediaPage />
    </Main>
  ),
});
