import { keys, type Me } from "@dougbot/client/boot";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { VideoStudio } from "@/components/video-studio/VideoStudio";

export const Route = createFileRoute("/org/$orgId/video-studio/")({
  validateSearch: (s: Record<string, unknown>): { project?: string; films?: boolean } =>
    typeof s.project === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(s.project)
      ? { project: s.project }
      : s.films === true
        ? { films: true }
        : {},
  loaderDeps: ({ search: { project } }) => ({ project }),
  loader: ({ context: { queryClient, api }, params: { orgId }, deps, cause }) => {
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined) return;
    const reviews = api.videoReviews;
    if (reviews?.list) {
      void queryClient.prefetchQuery({
        queryKey: ["org", orgId, "video-reviews"] as const,
        queryFn: async () => (await reviews.list(orgId)).reviews,
        staleTime: 30_000,
      });
    }
    const studio = api.studio;
    const userId = queryClient.getQueryData<Me | null>(keys.me)?.user.id;
    if (!deps.project && studio?.list && userId) {
      void queryClient.prefetchQuery({
        queryKey: ["org", orgId, "video-studio", userId] as const,
        queryFn: () => studio.list(orgId),
        staleTime: 15_000,
      });
    }
  },
  component: function StudioRoute() {
    const { orgId } = Route.useParams();
    const { project, films } = Route.useSearch();
    const navigate = useNavigate();
    return (
      <Main>
        <VideoStudio
          key={orgId}
          project={project}
          films={films}
          onSelect={(id) =>
            void navigate({
              to: "/org/$orgId/video-studio",
              params: { orgId },
              search: id ? { project: id } : {},
              replace: true,
            })
          }
          onClose={() => void navigate({ to: "/org/$orgId/tools", params: { orgId } })}
        />
      </Main>
    );
  },
});
