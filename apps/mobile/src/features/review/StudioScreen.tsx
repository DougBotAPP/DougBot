import { useVideoReviews } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import type { StudioApi, StudioProject } from "@dougbot/ui/app-api";
import { matchesWords } from "@dougbot/ui/search";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useIsFocused } from "expo-router";
import { useDeferredValue, useMemo, useState } from "react";
import { RefreshControl, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, Chip, GroupedHeader, GroupedList, GroupedRow, SearchField, SkeletonList, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { useMeId, usePullRefresh, useWhen } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { studioStyles as styles, useStudioWords } from "./StudioFields";
import { StudioEntries, StudioFilm } from "./StudioLibrary";
import { StudioProduction } from "./StudioProduction";
import { StudioStartForm } from "./StudioStartForm";
import { working } from "./studio-logic";

const productionHref = (id: string) => `/video-studio?page=production&production=${encodeURIComponent(id)}` as const;

/** Each step stays on its own Studio stack. */
export function StudioScreen({ studio, page, id }: { studio: StudioApi; page: string; id?: string }) {
  const { org, orgId } = useOrg();
  const me = useMeId();
  const qc = useQueryClient();
  const mayCreate = can(org, "assign_work") && can(org, "upload_files");
  const listKey = ["org", orgId, "video-studio", me] as const;
  const projectKey = (key: string) => [...listKey, key] as const;
  const saved = (project: StudioProject) => {
    qc.setQueryData(projectKey(project.id), project);
    void qc.invalidateQueries({ queryKey: listKey, exact: true });
  };
  if (page === "production" && id)
    return (
      <StudioProduction
        key={`${orgId}:${id}`}
        id={id}
        studio={studio}
        queryKey={projectKey(id)}
        saved={saved}
        mayCreate={mayCreate}
      />
    );
  if (mayCreate && (page === "idea" || page === "footage"))
    return (
      <StudioStartForm
        key={orgId}
        studio={studio}
        footage={page === "footage"}
        created={(project) => {
          saved(project);
          router.replace(productionHref(project.id));
        }}
      />
    );
  return <StudioHome studio={studio} orgId={orgId} queryKey={listKey} mayCreate={mayCreate} />;
}

function StudioHome({
  studio,
  orgId,
  queryKey,
  mayCreate,
}: {
  studio: StudioApi;
  orgId: string;
  queryKey: readonly unknown[];
  mayCreate: boolean;
}) {
  const w = useStudioWords();
  const when = useWhen();
  const focused = useIsFocused();
  const reviews = useVideoReviews(orgId, focused);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [limit, setLimit] = useState(8);
  const films = useMemo(
    () => reviews.data?.filter((r) => r.medium === "video" && r.artifactId && r.status !== "archived") ?? [],
    [reviews.data],
  );
  const projects = useQuery({
    queryKey,
    queryFn: () => studio.list(orgId),
    enabled: focused,
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.some((project) => working(project.stage)) ? 6_000 : false),
  });
  const pull = usePullRefresh(async () => {
    await Promise.all([projects.refetch(), reviews.refetch()]);
  });
  const { videos, rows } = useMemo(() => {
    const trimmed = deferredQuery.trim();
    if (!trimmed) return { videos: films, rows: projects.data ?? [] };
    const find = (r: { title: string; client: string }) => matchesWords(`${r.title} ${r.client}`, trimmed);
    return { videos: films.filter(find), rows: projects.data?.filter(find) ?? [] };
  }, [films, projects.data, deferredQuery]);
  const more = videos.length > limit || rows.length > limit;
  return (
    <PushedLargeTitle
      title={w.studio}
      aside={<Chip label={w.brand} />}
      grouped
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
    >
      <View style={styles.page}>
        {mayCreate ? <StudioEntries /> : <Text tone="muted">{w.readOnly}</Text>}
        {query || films.length + (projects.data?.length ?? 0) > 5 ? (
          <SearchField
            raised
            placeholder={w.pt ? "Buscar por título ou cliente" : "Search by title or client"}
            value={query}
            onChangeText={(v) => {
              setQuery(v);
              setLimit(8);
            }}
          />
        ) : null}
        {reviews.isLoading ? <SkeletonList rows={1} /> : null}
        {reviews.isError ? <RetryLine onRetry={() => void reviews.refetch()} /> : null}
        {videos.length ? (
          <View style={styles.actions}>
            <GroupedHeader>{w.pt ? "Revisar cenas" : "Review scenes"}</GroupedHeader>
            {videos.slice(0, limit).map((f) => (
              <StudioFilm key={f.id} film={f} />
            ))}
          </View>
        ) : null}
        {projects.isLoading ? <SkeletonList rows={3} /> : null}
        {projects.isError ? <RetryLine onRetry={() => void projects.refetch()} /> : null}
        {rows.length ? (
          <View style={styles.field}>
            <GroupedHeader>{w.recent}</GroupedHeader>
            <GroupedList>
              {rows.slice(0, limit).map((project) => (
                <GroupedRow
                  key={project.id}
                  icon={working(project.stage) ? "clock" : project.stage === "ready" ? "play" : "layers"}
                  label={project.title}
                  labelLines={0}
                  sub={[project.client, w.stage[project.stage], when.short(project.updatedAt)]
                    .filter(Boolean)
                    .join(" · ")}
                  subLines={0}
                  chevron
                  onPress={() => router.push(productionHref(project.id))}
                />
              ))}
            </GroupedList>
          </View>
        ) : null}
        {more ? (
          <Button
            wide
            variant="secondary"
            label={w.pt ? "Mostrar mais" : "Show more"}
            onPress={() => setLimit((n) => n + 8)}
          />
        ) : null}
        {reviews.isSuccess && projects.isSuccess && !videos.length && !rows.length ? (
          <Text tone="muted" variant="subhead">
            {query
              ? w.pt
                ? "Nenhum vídeo encontrado."
                : "No videos found."
              : w.pt
                ? "Suas produções e os vídeos da equipe para revisar vão aparecer aqui."
                : "Your projects and team videos for review will appear here."}
          </Text>
        ) : null}
      </View>
    </PushedLargeTitle>
  );
}
