import {
  ApiError,
  type ReviewScenesInput,
  timecode,
  useApi,
  useReviewScenes,
  useVideoReview,
  useVideoReviews,
  type VideoReview,
  type VideoReviewNote,
} from "@dougbot/client";
import { sceneIndex } from "@dougbot/client/lib/film-review";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { openLink } from "@/lib/open-link";
import {
  Button,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  type HeaderAction,
  type HeaderMenuItem,
  Icon,
  Segmented,
  Sheet,
  Text,
  useTheme,
  useToast,
} from "@/ui";
import { router } from "@/ui/navigation";
import { chooseAction } from "../settings/parts";
import { useOrgId } from "../shared/hooks";
import { PushedHeader, successHaptic, useSurface } from "../shared/parts";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { Decided, Decision } from "./Decision";
import { DesignReview } from "./DesignReview";
import { videoDownloadFileName } from "./design-logic";
import { useReviewDownload } from "./download";
import { notesOf, reviewOpen, versionFile } from "./logic";
import { useReviewWords } from "./media";
import { type Draft, NoteDraft } from "./NoteDraft";
import { ReviewNotes } from "./ReviewNotes";
import { ReviewPages } from "./ReviewPages";
import { ReviewStage, type StageControls } from "./ReviewStage";
import { ReviewStrip } from "./ReviewStrip";
import { SendNext } from "./SendWorkScreen";
import { StudioRecut } from "./StudioRecut";
import { type MarkerEdit, StudioSceneSheet } from "./StudioSceneSheet";
import {
  filmNavigation,
  nextPending,
  notesByScene,
  playerScenes,
  previewTimes,
  sceneUpdate,
  toggleScene,
} from "./scene-logic";

const reviewDateFormats = new Map<string, Intl.DateTimeFormat>();
function formatReviewWhen(iso: string, locale: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return d.toString();
  const key = locale || "default";
  let fmt = reviewDateFormats.get(key);
  if (!fmt) {
    if (reviewDateFormats.size >= 16) reviewDateFormats.clear();
    fmt = new Intl.DateTimeFormat(locale || undefined, {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    reviewDateFormats.set(key, fmt);
  }
  return fmt.format(d);
}

/**
 * One video's Revisor on the phone (docs/adr/doug-0007-video-review.md), the same review as the web's: the player
 * (a tap on the picture pauses it and opens a note at that moment and point), the version's notes, the brief and its
 * links, and while the newest version is in review "Aprovar" or "Pedir ajustes" at the foot. The decision goes back
 * to the agent's conversation as this person's message.
 */
export function ReviewScreen({ id, studio = false }: { id: string; studio?: boolean }) {
  const w = useReviewWords();
  const { colors: c } = useTheme();
  const orgId = useOrgId();
  const q = useVideoReview(orgId, id);
  if (!q.data) {
    const missing = q.error instanceof ApiError && q.error.status === 404;
    return (
      <View style={[styles.fill, { backgroundColor: c.grouped }]}>
        <PushedHeader title="" solid={false} grouped />
        <View style={styles.center}>
          {q.isLoading ? (
            <ActivityIndicator color={c.muted} />
          ) : missing ? (
            <Text tone="muted" style={styles.centerText}>
              {w.notFound}
            </Text>
          ) : (
            <RetryLine onRetry={() => void q.refetch()} />
          )}
        </View>
      </View>
    );
  }
  // A design piece has slides, not a player (docs/adr/doug-0010-design-review.md).
  if (q.data.medium === "design") return <DesignReview review={q.data} />;
  return <Detail studio={studio} key={q.data.id} review={q.data} />;
}

function formatDuration(fromIso: string, toIso: string) {
  const minutes = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  return `${Math.round(hours / 24)} d`;
}

function Detail({ review, studio }: { review: VideoReview; studio: boolean }) {
  const w = useReviewWords();
  const s = w.studio;
  const toast = useToast();
  const { t, i18n } = useTranslation();
  const { colors: c } = useTheme();
  const api = useApi();
  const orgId = useOrgId();
  const surface = useSurface();
  const reviews = useVideoReviews(
    orgId,
    studio ? !!(review.taskId || review.film) && !review.filmParts : !!review.taskId,
  );
  const save = useReviewScenes(orgId, review.id);
  const [version, setVersion] = useState(review.version);
  const [duration, setDuration] = useState(0);
  const [index, setIndex] = useState(0);
  const [editing, setEditing] = useState<MarkerEdit | null>(null);
  const [bottom, setBottom] = useState(130);
  const [allNotes, setAllNotes] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  // The light copy plays (4G); HD swaps to the original at the same place.
  const [hd, setHd] = useState(false);
  const startAt = useRef(0);
  const controls = useRef<StageControls | null>(null);
  const scroll = useRef<{ scrollTo: (o: { y: number; animated?: boolean }) => void } | null>(null);
  const showVersion = useCallback((next: number) => {
    startAt.current = 0;
    setDuration(0);
    setAllNotes(false);
    setVersion(next);
    setEditing(null);
    setDraft(null);
  }, []);
  // A new version (the agent sent the next one) is the one shown.
  const latest = useRef(review.version);
  useEffect(() => {
    if (latest.current === review.version) return;
    latest.current = review.version;
    showVersion(review.version);
  }, [review.version, showVersion]);

  const file = versionFile(review, version);
  const open = reviewOpen(review, version);
  const notes = useMemo(() => notesOf(review.notes, version), [review.notes, version]);
  const shownVersion = review.versions.find((v) => v.version === version);
  const scenes = useMemo(() => (studio ? playerScenes(shownVersion, duration) : []), [shownVersion, duration, studio]);
  // The clock ticks ten times a second. Only redraw the screen when crossing a cut, including after a new split.
  useEffect(() => setIndex(sceneIndex(scenes, Math.round(startAt.current))), [scenes]);
  const scene = scenes.length > 1 ? scenes[index] : undefined;
  const times = useMemo(() => previewTimes(scenes), [scenes]);
  const next = nextPending(scenes, index);
  const byScene = useMemo(() => notesByScene(scenes, notes), [scenes, notes]);
  const visibleNotes = scene && !allNotes ? byScene[index] : notes;
  const checkedUntil = studio && shownVersion?.checkedUntilMs;
  const alerts = !studio
    ? undefined
    : shownVersion?.captionAlerts?.filter((a) => !scene || allNotes || sceneIndex(scenes, a.atMs) === index);
  const change =
    studio && open && api.videoReviews?.updateScenes ? toggleScene(shownVersion, duration, scenes, index) : undefined;
  const header = [review.client, w.version(version), w.status[review.status]].filter(Boolean).join(" · ");
  const dl = useReviewDownload();
  const canDownloadVideo = review.status !== "archived" && Boolean(file);
  const originalVideoUrl =
    canDownloadVideo && file
      ? (api.videoReviews?.videoUrl(orgId, review.id, version, { original: true }) ??
        api.artifacts.fileUrl(orgId, file))
      : "";
  const videoTarget = {
    url: originalVideoUrl,
    cacheKey: `${review.id}-v${version}-video`,
    fileName: videoDownloadFileName(review.title, version),
    mime: "video/mp4",
    mediaKind: "video" as const,
  };
  const menuChoices: HeaderMenuItem[] = originalVideoUrl
    ? [
        {
          icon: "download",
          sf: "square.and.arrow.down",
          label: w.download,
          onPress: () => void dl.download(videoTarget, "download"),
        },
        {
          icon: "photos",
          sf: "photo.on.rectangle",
          label: t("mobile.files.savePhotos"),
          onPress: () => void dl.saveToPhotos(videoTarget),
        },
        {
          icon: "share",
          sf: "square.and.arrow.up",
          label: t("mobile.files.send"),
          onPress: () => void dl.share(videoTarget),
        },
      ]
    : [];
  const headerActions: HeaderAction[] = originalVideoUrl
    ? [
        {
          icon: "download",
          sf: "square.and.arrow.down",
          label: w.download,
          disabled: dl.busy !== null,
          onPress: () => void dl.download(videoTarget, "download"),
        },
        {
          icon: "more",
          sf: "ellipsis",
          label: t("mobile.files.more"),
          disabled: dl.busy !== null,
          menu: menuChoices,
          onPress: () => chooseAction(review.title, menuChoices, t("mobile.common.cancel")),
        },
      ]
    : [];
  const approvedDock = !open && version === review.version && review.status === "approved" && Boolean(originalVideoUrl);
  const dockActions = approvedDock ? (
    <View style={styles.row}>
      <View style={styles.grow}>
        <Button
          variant="secondary"
          wide
          label={t("mobile.files.savePhotos")}
          loading={dl.busy === "photos"}
          disabled={dl.busy !== null}
          onPress={() => void dl.saveToPhotos(videoTarget)}
        />
      </View>
      <View style={styles.grow}>
        <Button
          variant="primary"
          wide
          label={w.download}
          loading={dl.busy === "download"}
          disabled={dl.busy !== null}
          onPress={() => void dl.download(videoTarget, "download")}
        />
      </View>
    </View>
  ) : undefined;
  const classicParts =
    !studio && review.taskId
      ? (reviews.data ?? [])
          .filter((r) => r.taskId === review.taskId)
          .sort((a, b) => (a.taskPart ?? 1) - (b.taskPart ?? 1))
      : [];
  const parts = useMemo(() => filmNavigation(review, reviews.data ?? [], w), [review, reviews.data, w]);
  const rounds = review.rounds ?? [];
  const fmtWhen = (iso: string) => formatReviewWhen(iso, i18n.language);

  const seek = (note: VideoReviewNote) => {
    controls.current?.seekNote(note);
    scroll.current?.scrollTo({ y: 0, animated: true });
  };

  const jump = (ms: number) => {
    controls.current?.jump(ms);
    scroll.current?.scrollTo({ y: 0, animated: true });
  };

  const markers =
    studio && open && api.videoReviews?.updateScenes && scenes[index]
      ? sceneUpdate(shownVersion, duration, scenes)
      : undefined;
  const editMarkers =
    markers && !deciding && !save.isPending
      ? () => {
          controls.current?.pause();
          setEditing({ input: markers, index, atMs: Math.round(controls.current?.now() ?? 0) });
        }
      : undefined;
  const changeScene = (change: ReviewScenesInput) => {
    if (!change || save.isPending || deciding) return;
    controls.current?.pause();
    save.mutate(change, {
      onSuccess: () => {
        setEditing(null);
        successHaptic();
      },
      onError: (e) =>
        toast({
          title: e instanceof ApiError && e.code === "video_review.stale_scenes" ? s.stale : w.failed,
          icon: "x",
        }),
    });
  };

  const canLeave = () => {
    if (draft || deciding || editing) toast({ title: s.unsaved, icon: "x" });
    return !draft && !editing && !deciding && !save.isPending;
  };

  const picture = (
    <>
      {classicParts.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.parts}>
          <Text variant="footnote" tone="muted" style={styles.partsLabel}>
            {w.editor.videosOfTask}
          </Text>
          {classicParts.map((part) => {
            const current = part.id === review.id;
            return (
              <Pressable
                key={part.id}
                onPress={() => !current && router.replace(`/review/${part.id}`)}
                accessibilityRole="button"
                accessibilityState={{ selected: current }}
                accessibilityLabel={`${w.editor.part(part.taskPart ?? 1)} · ${w.status[part.status]}`}
                style={[
                  styles.partPill,
                  { borderColor: current ? c.ink : c.line2, backgroundColor: current ? c.ink : "transparent" },
                ]}
              >
                {part.status === "approved" ? (
                  <Icon name="check" size={12} color={current ? c.bg : c.ink} />
                ) : part.status === "changes" ? (
                  <Icon name="pen" size={12} color={current ? c.bg : c.ink} />
                ) : null}
                <Text variant="footnote" style={{ color: current ? c.bg : c.ink, fontVariant: ["tabular-nums"] }}>
                  {part.taskPart ?? 1}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
      {studio && parts.items.length > 1 ? (
        <ReviewStrip
          film
          title={review.film?.title ?? w.editor.videosOfTask}
          active={parts.active}
          items={parts.items}
          onPick={(i) => {
            const id = parts.items[i]?.id;
            if (!id || !canLeave()) return;
            if (id === review.id) return jump(0);
            controls.current?.pause();
            router.replace(`/video-studio?review=${encodeURIComponent(id)}`);
          }}
        />
      ) : null}
      {review.versions.length > 1 ? (
        <Segmented
          wide
          value={String(version)}
          onChange={(v) => {
            if (Number(v) !== version && canLeave()) showVersion(Number(v));
          }}
          items={review.versions.map((v) => ({ key: String(v.version), label: w.version(v.version) }))}
        />
      ) : null}
      {file ? (
        <ReviewStage
          key={`${file}:${version}:${hd}`}
          version={version}
          uri={
            api.videoReviews?.videoUrl(orgId, review.id, version, { original: hd }) ??
            api.artifacts.fileUrl(orgId, file)
          }
          studio={studio}
          scene={scene}
          startMs={startAt.current}
          notes={notes}
          draft={draft && draft.x !== null && draft.y !== null ? { ...draft, x: draft.x, y: draft.y } : null}
          controls={controls}
          onDuration={setDuration}
          onTime={(ms) => {
            startAt.current = ms;
            const next = sceneIndex(scenes, Math.round(ms));
            if (next !== index) setIndex(next);
          }}
          onPoint={studio && !open ? undefined : (p) => (open ? setDraft({ ...p, endMs: null }) : undefined)}
        >
          {scene ? (
            <View style={styles.scenes}>
              <ReviewStrip
                title={scene.label || `${s.scene} ${index + 1}`}
                onEdit={editMarkers}
                beforeBrowse={() => controls.current?.pause()}
                active={index}
                items={scenes.map((item, i) => ({
                  label: `${s.scene} ${i + 1}`,
                  title: item.label,
                  time: timecode(item.startMs),
                  seconds: times[i],
                  status: item.approved
                    ? "approved"
                    : byScene[i].length && review.status === "changes"
                      ? "changes"
                      : "in_review",
                  count: byScene[i].length,
                }))}
                onPick={(i) => controls.current?.jump(scenes[i].startMs)}
              />
              <View style={styles.row}>
                <Text variant="footnote" tone="muted" style={styles.grow}>
                  {timecode(scene.startMs)} – {timecode(scene.endMs)}
                </Text>
                {next >= 0 ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    label={s.next}
                    onPress={() => controls.current?.jump(scenes[next].startMs)}
                  />
                ) : null}
              </View>
              {!shownVersion?.scenes?.length ? <Text variant="footnote">{s.manual}</Text> : null}
            </View>
          ) : editMarkers ? (
            <Button variant="secondary" label={s.edit} onPress={editMarkers} />
          ) : null}
        </ReviewStage>
      ) : null}
      {shownVersion?.light || (!studio && !approvedDock && originalVideoUrl) ? (
        <View style={styles.row}>
          {shownVersion?.light ? (
            <View style={styles.grow}>
              <Button
                variant={hd ? "primary" : "secondary"}
                size="sm"
                wide={!approvedDock && Boolean(originalVideoUrl)}
                label={w.hd}
                hint={hd ? w.hdOn : w.hdOff}
                onPress={() => {
                  startAt.current = controls.current?.now() ?? 0;
                  setDuration(0);
                  setHd((on) => !on);
                }}
              />
            </View>
          ) : null}
          {!studio && !approvedDock && originalVideoUrl ? (
            <View style={styles.grow}>
              <Button
                variant="secondary"
                size="sm"
                wide={Boolean(shownVersion?.light)}
                label={w.download}
                loading={dl.busy === "download"}
                disabled={dl.busy !== null}
                onPress={() => void dl.download(videoTarget, "download")}
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </>
  );
  const talk = (
    <>
      <SendNext review={review} />
      {shownVersion?.note ? (
        <Text variant="footnote" tone="muted">
          {`${w.versionNote}: ${shownVersion.note}`}
        </Text>
      ) : null}

      {open ? (
        <View style={styles.row}>
          <View style={styles.grow}>
            <Button
              variant="secondary"
              size="sm"
              wide
              label={w.noteHere}
              onPress={() => {
                controls.current?.pause();
                setDraft({ atMs: Math.round(controls.current?.now() ?? 0), endMs: null, x: null, y: null });
              }}
            />
          </View>
          <View style={styles.grow}>
            <Button
              variant="secondary"
              size="sm"
              wide
              label={w.wholeNote}
              onPress={() => {
                if (studio) controls.current?.pause();
                setAllNotes(true);
                setDraft({ atMs: null, endMs: null, x: null, y: null });
              }}
            />
          </View>
        </View>
      ) : null}
      {open && !draft ? (
        <Text variant="footnote" tone="faint" style={styles.hint}>
          {studio
            ? i18n.language.startsWith("pt")
              ? "Toque para marcar um ponto. Segure e arraste para marcar uma área."
              : "Tap to mark a point. Hold and drag to mark an area."
            : w.tapHint}
        </Text>
      ) : null}

      <GroupedHeader>{w.notesTitle}</GroupedHeader>
      {scene ? (
        <Segmented
          wide
          value={allNotes ? "all" : "scene"}
          onChange={(v) => setAllNotes(v === "all")}
          items={[
            { key: "scene", label: s.notes },
            { key: "all", label: `${s.all} (${notes.length})` },
          ]}
        />
      ) : null}
      {checkedUntil ? (
        <GroupedList>
          <GroupedRow label={s.checked(timecode(checkedUntil))} labelLines={0} onPress={() => jump(checkedUntil)} />
        </GroupedList>
      ) : null}
      {alerts?.length ? (
        <GroupedList>
          {alerts.map(({ atMs, endMs, code }) => (
            <GroupedRow
              key={`${code}:${atMs}:${endMs}`}
              label={code === "low_caption_contrast" ? s.caption : s.unsafe}
              labelLines={0}
              sub={timecode(atMs)}
              onPress={() => jump(atMs)}
              buttons={
                open
                  ? [
                      {
                        icon: "flag",
                        label: s.report,
                        onPress: () => {
                          jump(atMs);
                          setDraft({ atMs, endMs: endMs ?? null, x: null, y: null, initialBody: s.falseAlarm });
                        },
                      },
                    ]
                  : undefined
              }
            />
          ))}
        </GroupedList>
      ) : null}
      {studio && version === review.version && !draft && !deciding ? (
        <StudioRecut review={review} busy={save.isPending} />
      ) : null}
      {visibleNotes.length > 0 ? (
        <ReviewNotes reviewId={review.id} notes={visibleNotes} onSeek={seek} />
      ) : (
        <View style={[styles.empty, surface]}>
          <Text variant="footnote" tone="muted">
            {scene && !allNotes ? s.empty : open ? w.noNotes : w.noNotesClosed}
          </Text>
        </View>
      )}

      <GroupedHeader>{w.briefTitle}</GroupedHeader>
      <View style={[styles.empty, surface]}>
        <Text variant="body" tone={review.brief ? "ink" : "muted"} selectable>
          {review.brief || w.noBrief}
        </Text>
      </View>
      {review.links.length > 0 ? (
        <GroupedList>
          {review.links.map((l) => (
            <GroupedRow
              key={l.url}
              icon="link"
              label={l.label || l.url}
              sub={l.label ? l.url : undefined}
              chevron
              onPress={() => openLink(l.url)}
            />
          ))}
        </GroupedList>
      ) : null}
      {!review.agent && !review.sender ? (
        <Text variant="footnote" tone="muted">
          {w.agentGone}
        </Text>
      ) : null}
      {rounds.length > 0 ? (
        <>
          <Pressable
            onPress={() => setLogOpen((o) => !o)}
            accessibilityRole="button"
            accessibilityState={{ expanded: logOpen }}
            style={styles.logToggle}
          >
            <GroupedHeader>{`${w.editor.log} · ${rounds.length}`}</GroupedHeader>
            <Icon name={logOpen ? "down" : "right"} size={14} color={c.muted} />
          </Pressable>
          {logOpen ? (
            <GroupedList>
              {[...rounds].reverse().map((r) => {
                const sub = [
                  w.editor.asked(r.askedBy, fmtWhen(r.askedAt)),
                  r.notified?.whatsapp
                    ? w.editor.told(r.notified.whatsapp.chat, fmtWhen(r.notified.whatsapp.at))
                    : r.notified?.error
                      ? w.editor.toldFailed(r.notified.error)
                      : w.editor.notTold,
                  r.seenAt ? w.editor.seen(fmtWhen(r.seenAt)) : w.editor.notSeen,
                  r.answeredAt && r.answeredVersion
                    ? w.editor.answered(
                        r.answeredVersion,
                        fmtWhen(r.answeredAt),
                        formatDuration(r.askedAt, r.answeredAt),
                      )
                    : w.editor.waiting,
                ].join("\n");
                return (
                  <GroupedRow
                    key={r.id}
                    label={r.fromClient ? `V${r.version} · ${w.editor.fromClient}` : `V${r.version}`}
                    sub={sub}
                    subLines={4}
                  />
                );
              })}
            </GroupedList>
          ) : null}
        </>
      ) : null}
    </>
  );
  const foot = open ? (
    <Decision
      key={review.version}
      review={review}
      approveLabel={studio && review.film ? s.approvePart : scene ? s.finish : w.approve}
      savingScene={save.isPending}
      onHeight={studio ? setBottom : undefined}
      scene={
        scene && change
          ? {
              index,
              approved: scene.approved,
              pause: () => controls.current?.pause(),
              toggle: () => changeScene(change),
              comment: () => {
                controls.current?.pause();
                setDraft({ atMs: scene.startMs, endMs: scene.endMs, x: null, y: null });
              },
            }
          : undefined
      }
      onBusy={setDeciding}
    />
  ) : (
    <Decided review={review} version={version} actions={dockActions} />
  );

  return (
    <View style={[styles.fill, { backgroundColor: c.grouped }]}>
      <PushedHeader title={review.title} subtitle={header} solid={false} grouped actions={headerActions} />
      <ReviewPages
        picture={picture}
        talk={talk}
        foot={foot}
        bottom={approvedDock ? 168 : studio && open ? bottom : 120}
        scroll={scroll}
      />
      {studio ? (
        <Sheet open={open && !!editing} solid onClose={() => setEditing(null)}>
          {editing ? (
            <StudioSceneSheet edit={editing} save={changeScene} busy={save.isPending} close={() => setEditing(null)} />
          ) : null}
        </Sheet>
      ) : null}
      {/* A note opens over the video, where the finger is, not at the foot of the screen; the picture's ring stays. */}
      <Sheet open={open && draft !== null} onClose={() => setDraft(null)} solid>
        {draft ? (
          <NoteDraft
            key={`${draft.atMs}:${draft.x}:${draft.y}`}
            bare
            review={review}
            version={version}
            draft={draft}
            studioEndMs={
              studio && draft.atMs !== null ? (scenes[sceneIndex(scenes, draft.atMs)]?.endMs ?? duration) : undefined
            }
            now={() => controls.current?.now() ?? 0}
            onEnd={(endMs) => setDraft((d) => (d ? { ...d, endMs } : d))}
            onClose={() => setDraft(null)}
          />
        ) : null}
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32 },
  centerText: { textAlign: "center" },
  row: { flexDirection: "row", gap: 8, alignItems: "center" },
  grow: { flex: 1, minWidth: 0 },
  hint: { textAlign: "center" },
  empty: { borderRadius: 16, padding: 12 },
  scenes: { alignSelf: "stretch", gap: 12 },
  parts: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2 },
  partsLabel: { marginRight: 2 },
  partPill: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    minWidth: 34,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1,
  },
  logToggle: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingRight: 4 },
  dock: { position: "absolute", left: 0, right: 0, bottom: 0 },
  dockIn: { paddingHorizontal: 16, paddingTop: 12, gap: 10 },
  decided: { paddingHorizontal: 16, paddingTop: 12, alignItems: "center" },
  message: { minHeight: 64, maxHeight: 140, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10 },
  say: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    minHeight: 52,
    borderRadius: 14,
    paddingHorizontal: 16,
  },
});
