import { useApi } from "@dougbot/client";
import type { StudioApi, StudioProject, StudioStart, StudioTeam } from "@dougbot/ui/app-api";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { usePreventRemove } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Linking, View } from "react-native";
import { Button, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, Locked, Segmented, Text, useToast } from "@/ui";
import { useErrorToast, useOrgId } from "../shared/hooks";
import { pickOne, showActionSheet } from "../shared/PickerSheet";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { streamedPart, useReviewWords } from "./media";
import { StudioDock, StudioField, studioStyles as styles, useStudioWords } from "./StudioFields";
import { StudioTeamPicker } from "./StudioTeam";
import {
  fitsStudio,
  MAX_SCENES,
  MAX_SOURCES,
  moveFootage,
  startInput,
  uploadFootage,
  validVoice,
} from "./studio-logic";
import { studioWords } from "./studio-words";
import { checkWork, type PickedFile, percent, pickedFile } from "./team-logic";

async function videos(from: "photos" | "files" | "camera", remaining: number) {
  if (from === "camera") {
    const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["videos"] });
    return result.assets?.map((asset) => pickedFile(asset, "video")) ?? [];
  }
  if (from === "photos") {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["videos"],
      allowsMultipleSelection: remaining > 1,
      selectionLimit: remaining,
      orderedSelection: true,
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
    });
    return result.assets?.map((asset) => pickedFile(asset, "video")) ?? [];
  }
  const result = await DocumentPicker.getDocumentAsync({
    type: "video/*",
    multiple: remaining > 1,
    copyToCacheDirectory: true,
  });
  return (
    result.assets?.map((a) =>
      pickedFile({ uri: a.uri, fileName: a.name, mimeType: a.mimeType, fileSize: a.size }, "video"),
    ) ?? []
  );
}

export function StudioStartForm({
  studio,
  footage,
  created,
}: {
  studio: StudioApi;
  footage: boolean;
  created: (project: StudioProject) => void;
}) {
  const w = useStudioWords();
  const r = useReviewWords();
  const { t } = useTranslation();
  const toast = useToast();
  const failed = useErrorToast();
  const orgId = useOrgId();
  const { artifacts } = useApi();
  const [files, setFiles] = useState<(PickedFile & { key: number })[]>([]);
  const nextKey = useRef(0);
  const [reference, setReference] = useState<PickedFile>();
  const [team, setTeam] = useState<StudioTeam>({});
  const [voice, setVoice] = useState("");
  const [brief, setBrief] = useState("");
  const [mode, setMode] = useState<StudioStart["mode"]>(footage ? "auto" : "plan");
  const [count, setCount] = useState(4);
  const [height, setHeight] = useState(120);
  const [aspect, setAspect] = useState<StudioStart["aspect"]>("16:9");
  const [language, setLanguage] = useState<StudioStart["language"]>(w.pt ? "pt" : "en");
  const [more, setMore] = useState(false);
  const [client, setClient] = useState("");
  const [remember, setRemember] = useState(false);
  const [bible, setBible] = useState("");
  const [preference, setPreference] = useState<StudioStart["preference"]>("balanced");
  const [progress, setProgress] = useState<{ file: number; count: number; percent: number } | "creating" | null>(null);
  const busy = progress !== null;
  const stop = useRef<AbortController | null>(null);
  const saved = useRef(new Map<PickedFile, string>());
  const leaving = useRef(false);
  const local = mode === "local";
  const scenes = local ? files.length : count;
  const validCount = scenes >= 1 && scenes <= MAX_SCENES;
  const ready =
    validCount &&
    (footage ? !!files.length : !!brief.trim()) &&
    (local || (validVoice(voice) && brief.trim().length <= 4000 && bible.trim().length <= 4000));

  useEffect(() => () => stop.current?.abort(), []);
  usePreventRemove(
    !!(
      files.length ||
      reference ||
      brief.trim() ||
      client.trim() ||
      bible.trim() ||
      voice.trim() ||
      Object.keys(team).length
    ),
    ({ repeat }) => {
      if (leaving.current) return repeat();
      Alert.alert(t("edit.unsaved"), undefined, [
        { text: t("edit.keepEditing"), style: "cancel" },
        {
          text: t("edit.discard"),
          style: "destructive",
          onPress: () => {
            leaving.current = true;
            stop.current?.abort();
            repeat();
          },
        },
      ]);
    },
  );

  async function add(from: "photos" | "files" | "camera") {
    try {
      if (from === "camera" && !(await ImagePicker.requestCameraPermissionsAsync()).granted) {
        toast({
          title: t("mobile.plus.noCamera"),
          icon: "camera",
          action: { label: t("mobile.common.openSettings"), onPress: () => void Linking.openSettings() },
        });
        return;
      }
      const picked = await videos(from, MAX_SOURCES - files.length);
      const problem = !fitsStudio([...files, ...picked]) ? w.limit : checkWork("video", picked, r.team);
      if (problem) toast({ title: problem, icon: "x" });
      else if (picked.length) setFiles([...files, ...picked.map((file) => ({ ...file, key: nextKey.current++ }))]);
    } catch (e) {
      failed(e);
    }
  }

  async function pickReference() {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
      });
      if (result.canceled) return;
      const image = pickedFile(result.assets[0], "reference");
      const problem = checkWork("design", [image], r.team);
      if (problem) toast({ title: problem, icon: "x" });
      else setReference(image);
    } catch (e) {
      failed(e);
    }
  }

  function pick() {
    const shown = showActionSheet(w.files, [
      { label: w.pt ? "Gravar vídeo" : "Record video", icon: "camera", onPress: () => void add("camera") },
      { icon: "photos", label: t("mobile.plus.photos"), onPress: () => void add("photos") },
      { label: t("mobile.plus.file"), onPress: () => void add("files") },
    ]);
    if (!shown) void add("photos");
  }

  async function submit() {
    if (!ready || stop.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    stop.current = controller;
    try {
      const batch = reference ? [reference] : files;
      const ids = await uploadFootage(batch, saved.current, signal, async (file, i) => {
        const progressOf = (sent: number) => {
          if (!signal.aborted) setProgress({ file: i + 1, count: batch.length, percent: percent(sent) });
        };
        progressOf(0);
        const part = streamedPart(file.uri, file.name, file.type) as unknown as Parameters<typeof artifacts.upload>[1];
        const uploaded = await artifacts.upload(orgId, part, { signal, onProgress: progressOf });
        return uploaded.id;
      });
      if (!ids || signal.aborted) return;
      const input = startInput({
        brief: local ? w.mode.local : brief.trim() || studioWords(language).defaultBrief,
        mode,
        language,
        aspect,
        count: scenes,
        sources: footage ? ids : [],
        ...(!footage && ids[0] ? { referenceId: ids[0] } : {}),
        ...(!local && voice.trim() ? { voice: voice.trim() } : {}),
        client,
        ...(!local && Object.keys(team).length ? { team } : {}),
        bible: local ? "" : bible,
        preference,
        remember: !!client.trim() && remember,
      });
      if (!input) return;
      setProgress("creating");
      const project = await studio.create(orgId, input);
      if (signal.aborted) return;
      leaving.current = true;
      created(project);
    } catch (e) {
      if (!signal.aborted) failed(e);
    } finally {
      stop.current = null;
      if (!leaving.current) setProgress(null);
    }
  }

  const dock = (
    <StudioDock onHeight={setHeight}>
      {!local ? <Text variant="footnote">{w.pt ? "A IA pode gerar custos." : "AI charges may apply."}</Text> : null}
      {mode !== "plan" ? <Text variant="footnote">{w.toReview}</Text> : null}
      {progress ? (
        <View style={styles.actions}>
          <Text variant="subhead" accessibilityLiveRegion="polite">
            {progress === "creating" ? w.creating : r.team.uploading(progress.file, progress.count, progress.percent)}
          </Text>
          {progress !== "creating" ? (
            <Button wide variant="secondary" label={r.cancel} onPress={() => stop.current?.abort()} />
          ) : null}
        </View>
      ) : (
        <Button
          wide
          variant="primary"
          label={footage ? w.mode[mode] : w.plan}
          disabled={!ready}
          onPress={() => void submit()}
        />
      )}
    </StudioDock>
  );
  return (
    <PushedLargeTitle title={footage ? w.footage : w.idea} grouped keyboard dock={dock} bottomInset={height}>
      <View style={styles.page}>
        <Locked when={busy} style={styles.form}>
          {footage ? (
            <>
              <View>
                <GroupedList>
                  {files.map((file, i) => (
                    <GroupedRow
                      key={file.key}
                      label={`${i + 1}. ${file.name}`}
                      labelLines={0}
                      sub={files.length > 1 ? (w.pt ? "Mudar posição" : "Change position") : undefined}
                      onPress={
                        files.length > 1
                          ? async () => {
                              const pick = await pickOne({
                                title: w.pt ? "Mover para a posição" : "Move to position",
                                value: String(i),
                                options: files.map((f, n) => ({ key: String(n), label: String(n + 1), sub: f.name })),
                              });
                              if (pick !== null) setFiles((list) => moveFootage(list, i, Number(pick)));
                            }
                          : undefined
                      }
                      remove={{
                        label: r.remove,
                        onPress: () => {
                          saved.current.delete(file);
                          setFiles(files.filter((f) => f !== file));
                        },
                      }}
                    />
                  ))}
                  {files.length < MAX_SOURCES ? <GroupedRow icon="plus" more label={w.files} onPress={pick} /> : null}
                </GroupedList>
                <GroupedFooter>{w.limit}</GroupedFooter>
              </View>
              <View style={styles.field}>
                <GroupedHeader>{w.choose}</GroupedHeader>
                <GroupedList>
                  {(["auto", "local", "plan"] as const).map((key) => (
                    <GroupedRow
                      key={key}
                      label={w.mode[key]}
                      labelLines={0}
                      checked={mode === key}
                      onPress={() => setMode(key)}
                    />
                  ))}
                </GroupedList>
                <GroupedFooter>{w.modeHint[mode]}</GroupedFooter>
              </View>
            </>
          ) : null}
          {!local ? (
            <StudioField
              label={footage ? w.editBrief : w.brief}
              multiline
              value={brief}
              onChangeText={setBrief}
              placeholder={footage ? w.editExample : w.briefExample}
              limit={{ max: 4000 }}
            />
          ) : null}
          <View style={styles.field}>
            <GroupedHeader>{w.aspect}</GroupedHeader>
            <Segmented
              wide
              items={["9:16", "16:9", "1:1"].map((key) => ({ key, label: key }))}
              value={aspect}
              onChange={(v) => setAspect(v as StudioStart["aspect"])}
            />
          </View>
          {!local ? (
            <>
              <GroupedList>
                <GroupedRow
                  label={w.pt ? "Cenas" : "Shots"}
                  icon="layers"
                  value={String(count)}
                  menu
                  onPress={async () => {
                    const n = await pickOne({
                      title: w.count,
                      search: false,
                      value: String(count),
                      options: Array.from({ length: MAX_SCENES }, (_, i) => ({
                        key: String(i + 1),
                        label: String(i + 1),
                      })),
                    });
                    if (n) setCount(Number(n));
                  }}
                />
              </GroupedList>
              <View style={styles.field}>
                <GroupedHeader>{w.language}</GroupedHeader>
                <Segmented
                  wide
                  items={[
                    { key: "pt", label: "Português" },
                    { key: "en", label: "English" },
                  ]}
                  value={language}
                  onChange={(v) => setLanguage(v as StudioStart["language"])}
                />
              </View>
            </>
          ) : null}
          <GroupedList>
            <GroupedRow icon="sliders" label={w.settings} onPress={() => setMore(!more)} checked={more} />
            {more && !footage ? (
              <GroupedRow
                label={w.reference}
                labelLines={0}
                icon="image"
                sub={reference?.name}
                onPress={() => void pickReference()}
                remove={reference ? { label: r.remove, onPress: () => setReference(undefined) } : undefined}
              />
            ) : null}
            {more && !footage ? (
              <GroupedRow
                label={w.preference}
                menu
                value={w.preferences[preference]}
                onPress={() => {
                  void pickOne({
                    title: w.preference,
                    value: preference,
                    options: Object.entries(w.preferences).map(([key, label]) => ({ key, label })),
                  }).then((key) => {
                    if (key) setPreference(key as StudioStart["preference"]);
                  });
                }}
              />
            ) : null}
          </GroupedList>
          {more ? (
            <>
              <StudioField label={w.client} value={client} onChangeText={setClient} maxLength={120} />
              {client.trim() ? (
                <GroupedList>
                  <GroupedRow
                    label={w.remember}
                    labelLines={0}
                    toggle={remember}
                    onPress={() => setRemember(!remember)}
                  />
                </GroupedList>
              ) : null}
              {!local ? (
                <>
                  <StudioField
                    label={w.bible}
                    value={bible}
                    onChangeText={setBible}
                    multiline
                    placeholder={w.bibleExample}
                    limit={{ max: 4000 }}
                  />
                  <Segmented
                    wide
                    value={voice}
                    onChange={(v) => setVoice(v)}
                    items={[
                      { key: "", label: w.pt ? "Sem voz" : "No voice" },
                      { key: "studio-female", label: w.pt ? "Feminina" : "Female" },
                      { key: "studio-male", label: w.pt ? "Masculina" : "Male" },
                    ]}
                  />
                  <StudioField
                    label={w.voice}
                    value={voice === "studio-female" || voice === "studio-male" ? "" : voice}
                    onChangeText={setVoice}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  <StudioTeamPicker team={team} onChange={setTeam} />
                  {!validVoice(voice) ? <Text tone="danger">{w.invalidVoice}</Text> : null}
                </>
              ) : null}
            </>
          ) : null}
        </Locked>
        {!local && !more && !validVoice(voice) ? <Text tone="danger">{w.invalidVoice}</Text> : null}
        {!local && voice.trim() ? <Text variant="footnote">{w.voiceCost}</Text> : null}
      </View>
    </PushedLargeTitle>
  );
}
