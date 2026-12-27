import { type ReviewScenesInput, timecode } from "@dougbot/client";
import { joinScene, splitScene } from "@dougbot/client/lib/film-review";
import { useState } from "react";
import { View } from "react-native";
import { Button, GroupedList, GroupedRow, Text } from "@/ui";
import { useReviewWords } from "./media";
import { StudioField, studioStyles } from "./StudioFields";

export type MarkerEdit = { input: ReviewScenesInput; index: number; atMs: number };

/** Keep the original boundaries and version until save, even if a teammate also edits them. */
export function StudioSceneSheet({
  edit,
  save,
  busy,
  close,
}: {
  edit: MarkerEdit;
  save: (next: ReviewScenesInput) => void;
  busy: boolean;
  close: () => void;
}) {
  const w = useReviewWords();
  const s = w.studio;
  const { index, atMs, input } = edit;
  const { scenes } = input;
  const selected = scenes[index];
  const [label, setLabel] = useState(selected.label);
  const [joinedLabel, setJoinedLabel] = useState(scenes[index - 1]?.label ?? "");
  const [action, setAction] = useState<"split" | "join" | null>(null);
  const target = action === "join" ? index - 1 : index;
  const name = action === "join" ? joinedLabel : label;
  const renamed = scenes.map((item, i) => (i === target ? { ...item, label: name.trim() } : item));
  const canSplit = selected.startMs < atMs && atMs < selected.endMs && scenes.length < 200;
  const next = action === "split" ? splitScene(renamed, atMs) : action === "join" ? joinScene(renamed, index) : renamed;
  return (
    <View style={studioStyles.form}>
      <Text variant="title">
        {s.scene} {index + 1} · {timecode(atMs)}
      </Text>
      <StudioField
        label={s.name}
        value={name}
        onChangeText={action === "join" ? setJoinedLabel : setLabel}
        maxLength={120}
        editable={!busy}
      />
      <GroupedList>
        <GroupedRow
          icon="frame"
          label={s.split}
          sub={canSplit ? timecode(atMs) : s.splitHint}
          subLines={0}
          disabled={busy || !canSplit}
          checked={action === "split"}
          onPress={() => setAction(action === "split" ? null : "split")}
        />
        {index > 0 ? (
          <GroupedRow
            icon="join"
            label={s.join}
            sub={scenes[index - 1].label || `${s.scene} ${index}`}
            labelLines={0}
            disabled={busy}
            checked={action === "join"}
            onPress={() => setAction(action === "join" ? null : "join")}
          />
        ) : null}
      </GroupedList>
      {action ? (
        <Text variant="footnote" tone="muted">
          {s.reset}
        </Text>
      ) : null}
      <Text variant="subhead">
        {timecode(next[target].startMs)} – {timecode(next[target].endMs)}
        {action === "split" ? `  ·  ${timecode(next[target + 1].startMs)} – ${timecode(next[target + 1].endMs)}` : ""}
      </Text>
      <Button
        wide
        variant="primary"
        label={s.save}
        loading={busy}
        disabled={!action && selected.label === label.trim()}
        onPress={() => save({ ...input, scenes: next })}
      />
      <Button wide variant="ghost" label={w.cancel} disabled={busy} onPress={close} />
    </View>
  );
}
