import {
  type DesktopViewState,
  isLiveFileKind,
  type LiveCallStageWork,
  useArtifact,
  useLivePresence,
} from "@dougbot/client";
import { useIsFocused } from "expo-router";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { useAppActive } from "@/lib/useAppActive";
import { Icon, IconButton, Text, useTheme } from "@/ui";
import { router } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { ScreenWatch } from "../computer/ScreenWatch";
import { LIVE_ICON, liveRoute } from "../live-files/routes";
import { PresentFaces } from "../live-files/shared/HereFaces";
import { LiveCover, liveCoverContent } from "../live-files/shared/LiveCover";
import { SheetList } from "../live-files/shared/SheetList";
import { AgentFace } from "../shared/Face";
import { useDirectory, useOrgId } from "../shared/hooks";
import { resolveCallStage } from "./logic";

const COVER_HEIGHT = 156;

/**
 * Live stage inside a mobile call (voice room or 1:1 agent call): shows either the agent's shared computer screen
 * (`ScreenWatch` with `wake`, tap to open interactive computer control) or a live file the agent is editing
 * (read-only preview via `SheetList` / `LiveCover`, tap to open full live editor). When both are active, provides a
 * one-tap switcher between File and Screen. Private files (403/404) stay hidden silently.
 */
const EMPTY_IDS: readonly string[] = [];

export const CallStageCard = memo(function CallStageCard({
  screenAgentIds,
  stageWork,
  onHideScreen,
  onClearStage,
}: {
  screenAgentIds: readonly string[];
  stageWork: LiveCallStageWork | null;
  onHideScreen?: (agentId: string) => void;
  onClearStage?: () => void;
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const orgId = useOrgId();
  const dir = useDirectory();
  const { width } = usePane();
  const focused = useIsFocused();
  const appActive = useAppActive();
  const [prefer, setPrefer] = useState<"file" | "screen">("file");
  const [screenState, setScreenState] = useState<DesktopViewState>("connecting");
  const lastFileId = useRef<string | null>(null);

  const artifactQ = useArtifact(orgId, stageWork?.fileId ?? null);
  const artifact = !artifactQ.isError && artifactQ.data && isLiveFileKind(artifactQ.data.kind) ? artifactQ.data : null;
  const hasFile = Boolean(stageWork && artifact);
  const presenceIds = useMemo(() => (hasFile && artifact ? [artifact.id] : EMPTY_IDS), [hasFile, artifact]);
  const presence = useLivePresence(orgId, presenceIds, { enabled: focused && appActive });
  const fileContent = useMemo(
    () => (artifact && isLiveFileKind(artifact.kind) ? liveCoverContent(artifact.content) : null),
    [artifact],
  );

  const fileId = hasFile && stageWork ? stageWork.fileId : null;
  useEffect(() => {
    if (fileId && fileId !== lastFileId.current) setPrefer("file");
    lastFileId.current = fileId;
  }, [fileId]);

  const stage = resolveCallStage({ screenAgentIds, hasFile, prefer });
  if (!stage.mode) return null;

  const cardWidth = Math.max(240, width - 32);

  if (stage.mode === "file" && stageWork && artifact && isLiveFileKind(artifact.kind)) {
    const kind = artifact.kind;
    const content = fileContent;
    const agentName = dir.nameOf({ type: "agent", id: stageWork.agentId });
    const openFile = () => router.push(liveRoute(kind, artifact.id));
    return (
      <View style={[styles.card, { backgroundColor: c.raised, borderColor: c.line2 }]}>
        {stage.hasBoth ? <ModeSwitcher mode="file" onSelect={setPrefer} /> : null}
        <View style={[styles.head, { borderBottomColor: c.line }]}>
          <Icon name={LIVE_ICON[kind]} size={18} color={c.ink} />
          <View style={styles.headText}>
            <Text variant="footnote" numberOfLines={1} style={styles.title}>
              {artifact.title}
            </Text>
            <Text variant="caption" tone="faint" numberOfLines={1}>
              {t("liveVoice.room.stageFile", { name: agentName })}
            </Text>
          </View>
          <PresentFaces present={presence.data?.[artifact.id]} ring={c.raised} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("liveVoice.room.openFile")}
            onPress={openFile}
            style={[styles.pillBtn, { backgroundColor: c.sunken }]}
          >
            <Text variant="caption" style={styles.pillText}>
              {t("liveVoice.room.openFile")}
            </Text>
          </Pressable>
          {onClearStage ? <IconButton icon="x" label={t("common.close")} onPress={onClearStage} /> : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${artifact.title}, ${t("liveVoice.room.openFile")}`}
          onPress={openFile}
          style={styles.fileBody}
        >
          {content ? (
            content.kind === "spreadsheet" ? (
              <SheetList preview={content.preview} />
            ) : (
              <LiveCover content={content} width={cardWidth - 2} height={COVER_HEIGHT} />
            )
          ) : (
            <View style={styles.emptyPreview}>
              <Text variant="footnote" tone="faint">
                {t("liveVoice.room.openFile")}
              </Text>
            </View>
          )}
        </Pressable>
      </View>
    );
  }

  if (stage.mode === "screen" && stage.screenAgentId) {
    const agentId = stage.screenAgentId;
    const agentName = dir.nameOf({ type: "agent", id: agentId });
    const unavailable = screenState === "forbidden" || screenState === "unavailable" || screenState === "outdated";
    const openComputer = () => router.push(`/computer/${agentId}`);
    return (
      <View style={[styles.card, { backgroundColor: c.raised, borderColor: c.line2 }]}>
        {stage.hasBoth ? <ModeSwitcher mode="screen" onSelect={setPrefer} /> : null}
        <View style={[styles.head, { borderBottomColor: c.line }]}>
          <AgentFace agentId={agentId} size={24} mode="run" />
          <View style={styles.headText}>
            <Text variant="footnote" numberOfLines={1} style={styles.title}>
              {t("liveVoice.room.stageScreen", { name: agentName })}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("liveVoice.room.openComputer")}
            onPress={openComputer}
            style={[styles.pillBtn, { backgroundColor: c.sunken }]}
          >
            <Text variant="caption" style={styles.pillText}>
              {t("liveVoice.room.openComputer")}
            </Text>
          </Pressable>
          {onHideScreen ? (
            <IconButton icon="x" label={t("liveVoice.room.hideScreen")} onPress={() => onHideScreen(agentId)} />
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("liveVoice.room.openComputer")}
          onPress={openComputer}
          style={styles.screenBody}
        >
          {unavailable ? (
            <View style={[styles.emptyPreview, { backgroundColor: c.sunken }]}>
              <Text variant="footnote" tone="faint">
                {t("liveVoice.room.screenUnavailable")}
              </Text>
            </View>
          ) : (
            <ScreenWatch agentId={agentId} connect wake radius={12} onState={setScreenState} />
          )}
        </Pressable>
      </View>
    );
  }

  return null;
});

const ModeSwitcher = memo(function ModeSwitcher({
  mode,
  onSelect,
}: {
  mode: "file" | "screen";
  onSelect: (m: "file" | "screen") => void;
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  return (
    <View style={[styles.switcher, { borderBottomColor: c.line }]}>
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected: mode === "file" }}
        onPress={() => onSelect("file")}
        style={[styles.switchBtn, mode === "file" ? { backgroundColor: c.sunken } : null]}
      >
        <Text variant="caption" tone={mode === "file" ? undefined : "faint"} style={styles.pillText}>
          {t("liveVoice.room.switchToFile")}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected: mode === "screen" }}
        onPress={() => onSelect("screen")}
        style={[styles.switchBtn, mode === "screen" ? { backgroundColor: c.sunken } : null]}
      >
        <Text variant="caption" tone={mode === "screen" ? undefined : "faint"} style={styles.pillText}>
          {t("liveVoice.room.switchToScreen")}
        </Text>
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    marginVertical: 8,
    alignSelf: "stretch",
  },
  switcher: {
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  switchBtn: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 10,
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headText: { flex: 1, minWidth: 0 },
  title: { fontWeight: "600" },
  pillBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
  },
  pillText: { fontWeight: "600" },
  fileBody: { maxHeight: 220, overflow: "hidden" },
  screenBody: { padding: 8 },
  emptyPreview: {
    height: 112,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
  },
});
