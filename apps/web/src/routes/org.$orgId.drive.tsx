import type { ArtifactFilters, ArtifactKind } from "@dougbot/client";
import { keys } from "@dougbot/client/boot";
import { ARTIFACT_KINDS } from "@dougbot/client/lib/artifact-kinds";
import {
  DRIVE_GROUPS,
  DRIVE_SORTS,
  type DriveGroup,
  type DriveSort,
  type DriveWho,
} from "@dougbot/client/lib/drive-constants";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { openSearch } from "@/lib/open-param";
import { DrivePage, type DriveSearchState } from "@/pages/DrivePage";

const isDriveGroup = (v: unknown): v is DriveGroup =>
  typeof v === "string" && (DRIVE_GROUPS as readonly string[]).includes(v);
const isDriveSort = (v: unknown): v is DriveSort =>
  typeof v === "string" && (DRIVE_SORTS as readonly string[]).includes(v);
const isDriveWho = (v: unknown): v is DriveWho => v === "agents" || v === "people" || v === "all";
const isArtifactKind = (v: string): v is ArtifactKind => (ARTIFACT_KINDS as readonly string[]).includes(v);

export interface DriveRouteSearch {
  artifact?: string;
  v?: number;
  open?: string | number;
  folder?: string;
  q?: string;
  who?: DriveWho;
  kind?: string;
  sort?: DriveSort;
  group?: DriveGroup;
  trash?: boolean;
}

/**
 * Drive: every artifact the viewer can see. `?artifact=…&v=…` opens one (shared links); `?open=…` its details;
 * `?folder=…` the folder open (docs/adr/doug-0036-drive-folders.md).
 */
export const Route = createFileRoute("/org/$orgId/drive")({
  loaderDeps: ({ search: { folder, q, who, kind, sort, trash } }) => ({ folder, q, who, kind, sort, trash }),
  loader: ({ context: { queryClient, api }, params: { orgId }, deps, cause }) => {
    const artifacts = api.artifacts;
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined || !artifacts) return;
    if (artifacts.folders) {
      void queryClient.prefetchQuery({
        queryKey: keys.driveFolders(orgId),
        queryFn: () => artifacts.folders(orgId),
        staleTime: 15_000,
      });
    }
    if (deps.trash) {
      if (artifacts.trash) {
        void queryClient.prefetchQuery({
          queryKey: [...keys.artifacts(orgId), "trash"] as const,
          queryFn: () => artifacts.trash(orgId),
          staleTime: 15_000,
        });
      }
      return;
    }
    if (!artifacts.page) return;
    const filters: ArtifactFilters = {};
    const trimmed = deps.q?.trim();
    if (trimmed) filters.q = trimmed;
    const kinds = deps.kind ? deps.kind.split(",").filter(isArtifactKind) : [];
    if (kinds.length > 0) filters.kinds = kinds;
    if (deps.who && deps.who !== "all") filters.who = deps.who;
    if (deps.sort && deps.sort !== "recent") filters.sort = deps.sort;
    const looking = Boolean(trimmed) || kinds.length > 0 || Boolean(filters.who);
    filters.folder = { id: deps.folder ?? null, deep: looking };
    void queryClient.prefetchInfiniteQuery({
      queryKey: keys.artifactList(orgId, filters),
      queryFn: ({ pageParam }) => artifacts.page(orgId, filters, pageParam || undefined),
      initialPageParam: "",
      staleTime: 15_000,
    });
  },
  validateSearch: (search: Record<string, unknown>): DriveRouteSearch => ({
    ...openSearch(search),
    artifact: typeof search.artifact === "string" ? search.artifact : undefined,
    v: typeof search.v === "number" && search.v > 0 ? search.v : undefined,
    folder: typeof search.folder === "string" && search.folder ? search.folder : undefined,
    q: typeof search.q === "string" && search.q ? search.q : undefined,
    who: isDriveWho(search.who) && search.who !== "all" ? search.who : undefined,
    kind:
      typeof search.kind === "string" && search.kind
        ? search.kind.split(",").filter(isArtifactKind).join(",") || undefined
        : undefined,
    sort: isDriveSort(search.sort) && search.sort !== "recent" ? search.sort : undefined,
    group: isDriveGroup(search.group) && search.group !== "date" ? search.group : undefined,
    trash: search.trash === true || search.trash === "true" ? true : undefined,
  }),
  component: function Page() {
    const { artifact, v, folder, q, who, kind, sort, group, trash } = Route.useSearch();
    const navigate = Route.useNavigate();
    const kinds = kind ? kind.split(",").filter(isArtifactKind) : undefined;
    return (
      <Main>
        <DrivePage
          open={artifact ? { id: artifact, version: v } : undefined}
          folderId={folder ?? null}
          onFolder={(id) => void navigate({ search: (s) => ({ ...s, folder: id ?? undefined }) })}
          urlSearch={{ q, who, kinds, sort, group, trash }}
          onSearchChange={(next: Partial<DriveSearchState>) =>
            void navigate({
              replace: true,
              search: (s) => ({
                ...s,
                ...("q" in next ? { q: next.q || undefined } : {}),
                ...("who" in next ? { who: next.who && next.who !== "all" ? next.who : undefined } : {}),
                ...("kinds" in next ? { kind: next.kinds?.length ? next.kinds.join(",") : undefined } : {}),
                ...("sort" in next ? { sort: next.sort && next.sort !== "recent" ? next.sort : undefined } : {}),
                ...("group" in next ? { group: next.group && next.group !== "date" ? next.group : undefined } : {}),
                ...("trash" in next ? { trash: next.trash ? true : undefined } : {}),
              }),
            })
          }
        />
      </Main>
    );
  },
});
