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
