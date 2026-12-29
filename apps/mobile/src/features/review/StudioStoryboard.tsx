import { timecode, useApi } from "@dougbot/client";
import type { StudioBoard, StudioProject, StudioScene } from "@dougbot/ui/app-api";
import { storyboardFrames } from "@dougbot/ui/studio-frames";
import { Image } from "expo-image";
import { useIsFocused } from "expo-router";
import { useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { Button, Chip, GroupedList, GroupedRow, IconButton, Text } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { usePane } from "@/ui/pane";
import { READING_WIDTH } from "@/ui/pane-layout";
import { SCREEN_X } from "@/ui/rhythm";
import { VideoPlayer } from "../files/VideoPlayer";
import { useOrgId } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { ownSource, useReviewWords } from "./media";
import { ReviewStage, type StageControls } from "./ReviewStage";
import { ReviewStrip } from "./ReviewStrip";
import { StudioField, studioStyles as styles, useStudioWords } from "./StudioFields";
import { editShot, latestMaster, milliseconds, positionShot, sceneLocked } from "./studio-logic";

type Patch = (patch: Partial<StudioScene>) => void;

function Trim({ id, scene, durationMs, patch }: { id: string; scene: StudioScene; durationMs: number; patch: Patch }) {
  const w = useStudioWords();
  const api = useApi();
  const orgId = useOrgId();
  const focused = useIsFocused();
  const controls = useRef<StageControls | null>(null);
  const [loaded, setLoaded] = useState(false);
  const start = scene.startMs ?? 0;
  const end = scene.endMs ?? durationMs;
  const show = (ms: number) => (Number.isFinite(ms) ? String(ms / 1000).replace(".", w.pt ? "," : ".") : "");
  // Keep the text (including a trailing decimal separator) until the person leaves this shot.
  const [from, setFrom] = useState(show(start));
  const [to, setTo] = useState(show(end));
  const change = (side: "startMs" | "endMs", value: string) => {
    if (side === "startMs") setFrom(value);
    else setTo(value);
    patch({ [side]: milliseconds(value) });
  };
  const mark = (side: "startMs" | "endMs") => {
    if (!controls.current) return;
    controls.current.pause();
    const ms = Math.max(0, Math.min(durationMs, Math.round(controls.current.now())));
    change(side, show(ms));
  };
  return (
    <>
      {focused ? (
        <ReviewStage
          uri={api.artifacts.fileUrl(orgId, id)}
          version={1}
          notes={[]}
          draft={null}
          controls={controls}
          startMs={start > 0 && start < durationMs ? start : 0}
          studio
          maxWidth={READING_WIDTH - 2 * SCREEN_X}
          onDuration={(ms) => setLoaded(ms > 0)}
        />
      ) : null}
      <View style={styles.row}>
        {(["startMs", "endMs"] as const).map((side) => (
          <View key={side} style={[styles.flex, styles.actions]}>
            <StudioField
              label={side === "startMs" ? w.start : w.end}
              keyboardType="decimal-pad"
              value={side === "startMs" ? from : to}
              onChangeText={(text) => change(side, text)}
            />
            <Button
              wide
              variant="secondary"
              disabled={!loaded}
              label={side === "startMs" ? w.markStart : w.markEnd}
              onPress={() => mark(side)}
            />
          </View>
        ))}
      </View>
      <GroupedList>
        <GroupedRow
          label={w.trim}
          toggle={!!scene.trimSilence}
          onPress={() => patch({ trimSilence: !scene.trimSilence })}
        />
      </GroupedList>
    </>
  );
}

function ShotFields({ project, scene, patch }: { project: StudioProject; scene: StudioScene; patch: Patch }) {
  const w = useStudioWords();
  const s = useReviewWords().studio;
  const index = scene.sourceIndex;
  const file = index !== undefined && project.sources[index];
  const id = index !== undefined && project.input.sources[index];
  const choose = file && project.sources.length > 1 && !latestMaster(project.outputs);
  async function pickSource() {
    const key = await pickOne({
      title: w.source,
      value: String(index),
      options: project.sources.map((item, i) => ({ key: String(i), label: item.name, sub: timecode(item.durationMs) })),
    });
    if (key === null || Number(key) === index) return;
    const source = project.sources[Number(key)];
    if (source) patch({ sourceIndex: Number(key), startMs: 0, endMs: source.durationMs });
  }
  async function pickDuration() {
    const key = await pickOne({
      title: w.duration,
      value: String(scene.seconds),
      options: Array.from({ length: 8 }, (_, i) => ({ key: String(i + 3), label: `${i + 3} s` })),
    });
    if (key) patch({ seconds: Number(key) });
  }
  return (
    <>
      <StudioField label={s.name} value={scene.label} onChangeText={(label) => patch({ label })} maxLength={120} />
      {file && id ? (
        <>
          <GroupedList>
            <GroupedRow
              label={w.source}
              sub={file.name}
              subLines={0}
              menu={choose}
              onPress={choose ? () => void pickSource() : undefined}
            />
          </GroupedList>
          <Trim key={id} id={id} scene={scene} durationMs={file.durationMs} patch={patch} />
        </>
      ) : (
        <>
          <StudioField
            label={w.visuals}
            value={scene.prompt}
            onChangeText={(prompt) => patch({ prompt })}
            multiline
            limit={{ max: 1500 }}
          />
          <StudioField
            label={w.camera}
            value={scene.camera}
            onChangeText={(camera) => patch({ camera })}
            multiline
            limit={{ max: 400 }}
          />
          <GroupedList>
            <GroupedRow
              label={w.duration}
              labelLines={0}
              value={`${scene.seconds} s`}
              menu
              onPress={() => void pickDuration()}
            />
          </GroupedList>
        </>
      )}
      <StudioField
        label={project.input.voice ? w.narration : w.script}
        value={scene.narration}
        onChangeText={(narration) => patch({ narration })}
        multiline
        limit={{ max: 500 }}
      />
      <StudioField
        label={w.caption}
        value={scene.caption ?? ""}
        onChangeText={(caption) => patch({ caption })}
        multiline
        limit={{ max: 200 }}
      />
    </>
  );
}

export function StudioStoryboard({
  project,
  board,
  change,
  edited,
  at,
  setAt,
}: {
  at: number;
  setAt: (i: number) => void;
  project: StudioProject;
  board: StudioBoard;
  change?: (board: StudioBoard) => void;
  edited: boolean;
}) {
  const w = useStudioWords();
  const s = useReviewWords().studio;
  const [editing, setEditing] = useState(false);
  const [details, setDetails] = useState(false);
  const api = useApi();
  const orgId = useOrgId();
  const index = Math.min(at, board.scenes.length - 1);
  const frames = storyboardFrames(project, board);
  const frame = frames?.[index];
  const focused = useIsFocused();
  const { width } = usePane();
  const clip = !edited && board.scenes[index]?.sourceIndex === undefined ? project.clips[index] : undefined;
  const clipSource = useMemo(() => (clip ? ownSource(api.artifacts.fileUrl(orgId, clip)) : null), [api, orgId, clip]);
  const frameSource = useMemo(
    () => (frame ? ownSource(api.artifacts.pictureUrl(orgId, frame, { size: "tile" })) : null),
    [api, orgId, frame],
  );
  const scene = board.scenes[index];
  if (!scene) return null;
  const file = scene.sourceIndex !== undefined ? project.sources[scene.sourceIndex] : null;
  const locked = sceneLocked(project, index);
  const approved = (n: number) => project.review?.status === "approved" || !!project.review?.scenes[n]?.approved;
  const moveLabel = w.pt ? "Mudar posição" : "Move shot";
  const move = async () => {
    if (!change) return;
    const value = await pickOne({
      title: moveLabel,
      value: String(index),
      options: board.scenes.map((item, n) => ({ key: String(n), label: sceneName(n), sub: item.label })),
    });
    if (value === null) return;
    const result = positionShot(project, board, index, Number(value));
    if (result === board) return;
    change(result);
    setAt(Number(value));
  };
  const price = !edited && project.stage === "quoted" && project.prices?.[index];
  const sceneName = (n: number) => `${s.scene} ${n + 1}`;
  const duration = (shot: StudioScene) =>
    Number.isFinite(shot.seconds) && shot.seconds > 0 ? timecode(Math.round(shot.seconds * 1000)) : "";
  return (
    <View style={styles.form}>
      <ReviewStrip
        title={s.board}
        planning={!project.review}
        active={index}
        onPick={setAt}
        items={board.scenes.map((item, i) => {
          const image =
            frames?.[i] ??
            (item.sourceIndex !== undefined
              ? project.input.sources[item.sourceIndex]
              : !edited
                ? project.clips[i]
                : undefined);
          return {
            label: sceneName(i),
            title: item.label,
            time: duration(item),
            image: image ? api.artifacts.pictureUrl(orgId, image, { size: "thumb" }) : undefined,
            count: 0,
            status: approved(i) ? "approved" : project.review?.status === "archived" ? "archived" : "in_review",
          };
        })}
      />
      {clip && clipSource && focused && !editing ? (
        <VideoPlayer
          key={clip}
          name={scene.label}
          source={clipSource}
          width={Math.min(width, READING_WIDTH) - 2 * SCREEN_X}
        />
      ) : frame && frameSource ? (
        <Image
          source={frameSource}
          recyclingKey={frame}
          transition={0}
          contentFit="contain"
          style={{
            width: "100%",
            aspectRatio: project.input.aspect === "16:9" ? 16 / 9 : project.input.aspect === "9:16" ? 9 / 16 : 1,
            maxHeight: 300,
            borderRadius: 16,
          }}
        />
      ) : null}
      <View style={styles.row}>
        <View style={styles.flex}>
          <Text variant="title">{scene.label || sceneName(index)}</Text>
          <Text variant="footnote" tone="muted">
            {[sceneName(index), duration(scene)].filter(Boolean).join(" · ")}
          </Text>
        </View>
        {approved(index) ? <Chip icon="lock" label={s.done} /> : null}
        {change && !locked && board.scenes.length > 1 && !latestMaster(project.outputs) ? (
          <IconButton plate icon="swap" label={moveLabel} onPress={() => void move()} />
        ) : null}
        {change && !locked ? (
          <IconButton
            plate
            icon={editing ? "check" : "pen"}
            label={editing ? w.viewShot : s.edit}
            onPress={() => setEditing((v) => !v)}
          />
        ) : null}
      </View>
      {editing && change && !locked ? (
        <>
          <ShotFields
            key={index}
            project={project}
            scene={scene}
            patch={(update) => change(editShot(project, board, index, update))}
          />
          <Button wide variant="secondary" label={w.viewShot} onPress={() => setEditing(false)} />
        </>
      ) : (
        <GlassCard style={styles.panel}>
          {file ? <Text variant="subhead">{file.name}</Text> : null}
          {scene.prompt ? <Text>{scene.prompt}</Text> : null}
          {scene.camera ? <Text tone="muted">{scene.camera}</Text> : null}
          {scene.narration ? (
            <Text>{`${project.input.voice ? w.narration : w.script} · ${scene.narration}`}</Text>
          ) : null}
          {scene.caption ? <Text>{`${w.caption} · ${scene.caption}`}</Text> : null}
          {price ? <Text variant="subhead">{`${price.model} · ${w.credits(price.credits)}`}</Text> : null}
        </GlassCard>
      )}
      {board.summary ? (
        <Text variant="callout" tone="muted">
          {board.summary}
        </Text>
      ) : null}
      {change && !project.review?.scenes.some((item) => item.approved) ? (
        <>
          <GroupedList>
            <GroupedRow label={w.projectSettings} labelLines={0} icon="pen" onPress={() => setDetails(!details)} />
          </GroupedList>
          {details ? (
            <>
              <StudioField
                label={w.title}
                value={board.title}
                onChangeText={(title) => change({ ...board, title })}
                maxLength={200}
              />
              <StudioField
                label={w.bible}
                value={board.bible}
                onChangeText={(bible) => change({ ...board, bible })}
                multiline
                limit={{ max: 4000 }}
              />
            </>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
