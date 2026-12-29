import { ApiError, timecode, useApi } from "@dougbot/client";
import type { StudioAction, StudioApi, StudioOutput, StudioProject } from "@dougbot/ui/app-api";
import { storyboardFrames } from "@dougbot/ui/studio-frames";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Image } from "expo-image";
import { useIsFocused, usePreventRemove } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Alert, RefreshControl, View } from "react-native";
import { Button, Chip, GroupedHeader, Locked, SkeletonList, Text, useToast } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { router } from "@/ui/navigation";
import { useColors, useErrorToast, useOrgId, usePullRefresh } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { successHaptic } from "../shared/parts";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { ownSource, useReviewWords } from "./media";
import { openReview } from "./open";
import { StudioDelivery } from "./StudioDelivery";
import { StudioDock, studioStyles as styles, useStudioWords } from "./StudioFields";
import { StudioStoryboard } from "./StudioStoryboard";
import {
  draftConflict,
  latestMaster,
  productionAction,
  type StudioDraft,
  sceneLocked,
  validScene,
  working,
} from "./studio-logic";

function Master({ output, review }: { output: StudioOutput; review: StudioProject["review"] }) {
  const w = useStudioWords();
  const r = useReviewWords();
  const api = useApi();
  const orgId = useOrgId();
  const qc = useQueryClient();
  const [failed, setFailed] = useState(false);
  const { reviewId, version, coverId, aspect, durationMs } = output;
  useEffect(() => {
    void qc.invalidateQueries({ queryKey: ["org", orgId, "video-reviews"], exact: true });
    void qc.invalidateQueries({ queryKey: ["org", orgId, "video-reviews", reviewId], exact: true });
  }, [qc, orgId, reviewId]);
  const status = review?.status;
  const coverSource = useMemo(
    () => (coverId ? ownSource(api.artifacts.pictureUrl(orgId, coverId, { size: "tile" })) : null),
    [api, orgId, coverId],
  );
  return (
    <GlassCard style={styles.panel}>
      {coverSource && coverId && !failed ? (
        <Image
          source={coverSource}
          recyclingKey={coverId}
          transition={0}
          contentFit="contain"
          style={{ width: "100%", aspectRatio: 16 / 9 }}
          onError={() => setFailed(true)}
        />
      ) : null}
      <Text variant="subhead">
        {[
          status === "approved" || status === "changes" || status === "in_review" || status === "archived"
            ? r.status[status]
            : "",
          timecode(durationMs),
          aspect,
        ]
          .filter(Boolean)
          .join(" · ")}
      </Text>
      <Button
        wide
        variant="primary"
        label={r.studio.open}
        onPress={() => router.push(`/video-studio?review=${encodeURIComponent(reviewId)}`)}
      />
      <Button wide variant="secondary" label={w.review(version)} onPress={() => openReview(reviewId)} />
      {review?.notes.length ? (
        <View style={styles.field}>
          <GroupedHeader>{w.notes}</GroupedHeader>
          <Text>{review.notes.join("\n")}</Text>
        </View>
      ) : null}
    </GlassCard>
  );
}

export function StudioProduction({
  studio,
  id,
  queryKey,
  mayCreate,
  saved,
}: {
  studio: StudioApi;
  id: string;
  queryKey: readonly unknown[];
  mayCreate: boolean;
  saved: (project: StudioProject) => void;
}) {
  const orgId = useOrgId();
  const w = useStudioWords();
  const r = useReviewWords();
  const { t } = useTranslation();
  const c = useColors();
  const focused = useIsFocused();
  const toast = useToast();
  const failed = useErrorToast();
  const qc = useQueryClient();
  const [draft, setDraft] = useState<StudioDraft | null>(null);
  const [at, setAt] = useState(0);
  const [height, setHeight] = useState(88);
  const [reset, setReset] = useState(0);
  const writing = useRef(false);
  const view = useQuery({
    queryKey,
    queryFn: () => studio.get(orgId, id),
    enabled: focused,
    staleTime: 0,
    refetchInterval: (q) => {
      if (!focused) return false;
      const data = q.state.data;
      if (!data) return false;
      if (working(data.stage)) return 3000;
      const status = data.review?.status;
      return status && status !== "approved" && status !== "archived" ? 15_000 : false;
    },
  });
  const action = useMutation({
    retry: false,
    mutationFn: ({ revision, action }: { revision: number; action: StudioAction }) =>
      studio.act(orgId, id, revision, action),
    onMutate: () => qc.cancelQueries({ queryKey }),
    onSettled: () => {
      writing.current = false;
    },
    onSuccess: (next, sent) => {
      saved(next);
      if (sent.action.kind === "quote" || sent.action.kind === "save") setDraft(null);
      if (sent.action.kind === "replan" || sent.action.kind === "local") setAt(0);
      if (sent.action.kind === "metrics" || sent.action.kind === "schedule") {
        successHaptic();
        toast({
          title:
            sent.action.kind === "metrics"
              ? w.resultsSaved
              : sent.action.cadence === "off"
                ? w.stoppedSeries
                : w.scheduled,
        });
      }
      if (sent.action.kind === "save") toast({ title: w.saved });
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) toast({ title: r.studio.stale, icon: "x" });
      else failed(e);
      void view.refetch();
    },
  });
  const pull = usePullRefresh(view.refetch);
  function discard(done: () => void) {
    Alert.alert(t("edit.unsaved"), undefined, [
      { text: t("edit.keepEditing"), style: "cancel" },
      { text: t("edit.discard"), style: "destructive", onPress: done },
    ]);
  }
  usePreventRemove(!!draft, ({ repeat }) => discard(repeat));
  const project = view.data;
  if (!project)
    return (
      <PushedLargeTitle title={w.studio} grouped>
        <View style={styles.page}>
          {view.isError ? <RetryLine onRetry={() => void view.refetch()} /> : <SkeletonList rows={3} />}
        </View>
      </PushedLargeTitle>
    );

  const { stage, clips, outputs, revision, spent, input, review } = project;
  const running = working(stage);
  const interrupted = stage === "failed" || stage === "stopped";
  const master = latestMaster(outputs);
  const board = draft?.board ?? project.board;
  const previews = board && storyboardFrames(project, board);
  const stale = !!draft && draftConflict(project, draft);
  const changedLayout = !!master && review?.scenes.length !== board?.scenes.length;
  const canEdit =
    mayCreate && !running && !stale && !changedLayout && board?.scenes.some((_, i) => !sceneLocked(project, i));
  const invalid = board?.scenes.findIndex((scene) => !validScene(scene, project.sources)) ?? -1;
  const tooLong = board && board.scenes.reduce((n, item) => n + Math.round(item.seconds * 1000), 0) > 21_600_000;
  const valid = !!board?.title.trim() && board.bible.length <= 4000 && invalid === -1 && !tooLong;
  const quote = productionAction(project, !!draft);
  const canRestart = mayCreate && !running && !master && !spent && !draft;
  const act = (request: StudioAction) => {
    if (writing.current || action.isPending) return;
    writing.current = true;
    action.mutate({ revision, action: request });
  };
  function confirm(title: string, label: string, request: StudioAction) {
    const message =
      request.kind === "produce"
        ? request.framesOnly
          ? w.onlyImages
          : [w.toReview, input.voice ? w.voiceCost : ""].filter(Boolean).join(" ")
        : undefined;
    Alert.alert(title, message, [
      { text: r.cancel, style: "cancel" },
      { text: label, onPress: () => act(request) },
    ]);
  }

  const dock =
    canEdit && board && (quote || draft || (stage !== "ready" && !interrupted)) ? (
      <StudioDock onHeight={setHeight}>
        {quote ? (
          <Button
            wide
            variant="primary"
            loading={action.isPending}
            disabled={!valid || view.isError || view.isFetching}
            label={[quote.framesOnly ? w.frames : w.produce, w.credits(quote.credits)].join(" · ")}
            onPress={() =>
              confirm(
                quote.framesOnly ? `${w.frames} · ${w.total(quote.credits)}` : w.confirm(quote.credits),
                quote.framesOnly ? w.frames : w.produce,
                quote,
              )
            }
          />
        ) : (
          <View style={styles.row}>
            {draft ? (
              <View style={styles.flex}>
                <Button
                  wide
                  variant="secondary"
                  disabled={!valid || action.isPending}
                  label={w.save}
                  onPress={() => act({ kind: "save", board })}
                />
              </View>
            ) : null}
            <View style={styles.flex}>
              <Button
                wide
                variant="primary"
                label={w.quote}
                disabled={!valid || action.isPending}
                onPress={() => act({ kind: "quote", board })}
              />
            </View>
          </View>
        )}
      </StudioDock>
    ) : null;
  return (
    <PushedLargeTitle
      key={stage}
      dock={dock}
      bottomInset={dock ? height : 24}
      title={project.title}
      grouped
      keyboard
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
    >
      <View style={styles.page}>
        <View style={styles.field}>
          {running ? (
            <View style={styles.row}>
              <ActivityIndicator color={c.muted} />
              <Text variant="subhead" style={styles.flex} accessibilityLiveRegion="polite">
                {w.stage[stage]}
              </Text>
            </View>
          ) : (
            <Chip tone={stage === "quoted" ? "wait" : "neutral"} label={w.stage[stage]} />
          )}
          {stage === "generating" ? (
            <Text variant="footnote">
              {w.progress((project.framesOnly ? (project.frames ?? []) : clips).filter(Boolean).length, clips.length)}
            </Text>
          ) : null}
          {spent > 0 ? <Text variant="footnote">{w.spent(spent)}</Text> : null}
          {stage === "failed" ? (
            <Text tone="muted">
              {/wallet|credit|video model/i.test(project.error ?? "")
                ? w.billingError
                : /voice|render|ffmpeg/i.test(project.error ?? "")
                  ? w.renderError
                  : w.recovered}
            </Text>
          ) : null}
        </View>
        {view.isError ? <RetryLine onRetry={() => void view.refetch()} /> : null}
        {running ? (
          <Button
            wide
            variant="secondary"
            loading={action.isPending}
            label={w.stop}
            onPress={() => act({ kind: "stop" })}
          />
        ) : null}
        {interrupted && !draft && mayCreate ? (
          <View style={styles.actions}>
            <Button
              wide
              variant="primary"
              loading={action.isPending}
              label={r.studio.retry}
              onPress={() => act({ kind: "retry" })}
            />
            {canRestart && input.sources.length && input.mode !== "local" ? (
              <Button
                wide
                variant="secondary"
                disabled={action.isPending}
                label={w.mode.local}
                onPress={() => act({ kind: "local" })}
              />
            ) : null}
          </View>
        ) : null}
        {master ? <Master key={master.artifactId} output={master} review={review} /> : null}
        {stale || changedLayout ? <Text tone="danger">{r.studio.stale}</Text> : null}
        {board && !running ? (
          <Locked when={action.isPending} style={styles.form}>
            <StudioStoryboard
              key={`${revision}-${reset}`}
              project={project}
              board={board}
              edited={!!draft}
              at={at}
              setAt={setAt}
              change={canEdit ? (next) => setDraft({ revision, board: next }) : undefined}
            />
            {invalid >= 0 ? <Text tone="danger">{w.invalid(invalid + 1)}</Text> : null}
            {!board.title.trim() ? <Text tone="danger">{w.needsTitle}</Text> : null}
            {tooLong ? <Text tone="danger">{w.tooLong}</Text> : null}
            {canEdit &&
            !input.sources.length &&
            !master &&
            !quote?.framesOnly &&
            !clips.some(Boolean) &&
            (!previews?.length || previews.some((id) => !id)) ? (
              <Button
                wide
                variant="secondary"
                label={w.frameQuote}
                disabled={!valid}
                onPress={() => act({ kind: "quote", board, framesOnly: true })}
              />
            ) : null}
            {canEdit && interrupted && !draft ? (
              <Button
                wide
                variant="secondary"
                label={w.quote}
                disabled={!valid}
                onPress={() => act({ kind: "quote", board })}
              />
            ) : null}
            {canEdit && stage === "failed" && !master && previews?.some(Boolean) ? (
              <Button
                wide
                variant="secondary"
                disabled={!valid}
                label={w.pt ? "Orçar vídeo sem usar as prévias" : "Quote video without previews"}
                onPress={() => act({ kind: "quote", board, skipPreviews: true })}
              />
            ) : null}
            {canEdit && quote?.framesOnly ? (
              <Button
                wide
                variant="secondary"
                label={w.quote}
                disabled={!valid}
                onPress={() => act({ kind: "quote", board })}
              />
            ) : null}
            {canRestart && !input.fromReview && input.mode === "plan" ? (
              <Button
                wide
                variant="secondary"
                label={w.replan}
                onPress={() => confirm(w.replanConfirm, w.replan, { kind: "replan" })}
              />
            ) : null}
          </Locked>
        ) : null}
        {!running && !draft && board ? (
          <StudioDelivery
            key={revision}
            at={at}
            mayCreate={mayCreate}
            busy={action.isPending || view.isError}
            project={project}
            act={act}
          />
        ) : null}
        {draft ? (
          <Button
            wide
            variant="secondary"
            label={stale ? w.refresh : w.restore}
            disabled={action.isPending}
            onPress={() =>
              discard(() => {
                setDraft(null);
                setReset((n) => n + 1);
              })
            }
          />
        ) : null}
      </View>
    </PushedLargeTitle>
  );
}
