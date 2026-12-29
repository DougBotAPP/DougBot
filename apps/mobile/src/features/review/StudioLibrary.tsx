import { useApi, type VideoReviewSummary } from "@dougbot/client";
import { Image } from "expo-image";
import { memo, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Icon, PressScale, Text, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { router } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { useOrgId } from "../shared/hooks";
import { ownSource, useReviewWords } from "./media";
import { useStudioWords } from "./StudioFields";

export function StudioEntries() {
  const { pt, idea, footage } = useStudioWords();
  const { colors: c } = useTheme();
  const { width, fontScale } = usePane();
  const small = width / fontScale < 350;
  return (
    <View style={[styles.entries, small && styles.stack]}>
      {(["idea", "footage"] as const).map((page) => {
        const create = page === "idea";
        const title = create ? (pt ? "Criar com IA" : "Create with AI") : pt ? "Editar vídeos" : "Edit footage";
        const sub = create
          ? pt
            ? "Da ideia às cenas"
            : "From idea to shots"
          : pt
            ? "Câmera ou galeria"
            : "Camera or library";
        return (
          <PressScale
            key={page}
            accessibilityRole="button"
            accessibilityLabel={create ? idea : footage}
            accessibilityHint={sub}
            style={!small && styles.grow}
            fill={!small}
            onPress={() => router.push(`/video-studio?page=${page}`)}
          >
            <GlassCard style={[styles.entry, small && styles.smallEntry]}>
              <View style={[styles.badge, { backgroundColor: create ? c.green : c.plate }]}>
                <Icon name={create ? "sparkle" : "review"} size={22} color={create ? c.greenInk : c.ink} />
              </View>
              <View style={[styles.text, small && styles.grow]}>
                <Text variant="title2">{title}</Text>
                <Text variant="footnote" tone="muted">
                  {sub}
                </Text>
              </View>
              {small ? <Icon name="right" color={c.muted} size={16} /> : null}
            </GlassCard>
          </PressScale>
        );
      })}
    </View>
  );
}

export const StudioFilm = memo(function StudioFilm({ film }: { film: VideoReviewSummary }) {
  const api = useApi();
  const orgId = useOrgId();
  const { colors: c } = useTheme();
  const w = useReviewWords();
  const source = film.poster || film.artifactId;
  const uri = source ? api.artifacts.pictureUrl(orgId, source, { size: "tile" }) : "";
  const imageSource = useMemo(() => (uri ? ownSource(uri, uri) : null), [uri]);
  const [failed, setFailed] = useState("");
  const detail = [
    film.client,
    w.version(film.version),
    film.openNotes ? w.notesOpen(film.openNotes) : w.status[film.status],
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <PressScale
      fill={false}
      accessibilityRole="button"
      accessibilityLabel={[film.title, detail, w.studio.open].join(", ")}
      onPress={() => router.push(`/video-studio?review=${encodeURIComponent(film.id)}`)}
    >
      <GlassCard style={styles.film}>
        <View style={[styles.poster, { backgroundColor: c.sunken }]}>
          {imageSource && uri && uri !== failed ? (
            <Image
              style={StyleSheet.absoluteFill}
              source={imageSource}
              recyclingKey={uri}
              transition={0}
              contentFit="cover"
              onError={() => setFailed(uri)}
            />
          ) : null}
          <View style={styles.play}>
            <Icon name="play" size={18} color="#fff" />
          </View>
        </View>
        <View style={[styles.text, styles.grow]}>
          <Text variant="title2">{film.title}</Text>
          <Text variant="footnote" tone="muted">
            {detail}
          </Text>
        </View>
        <Icon name="right" color={c.muted} size={16} />
      </GlassCard>
    </PressScale>
  );
});
const styles = StyleSheet.create({
  entries: { flexDirection: "row", gap: 12 },
  stack: { flexDirection: "column", gap: 8 },
  grow: { flex: 1, minWidth: 0 },
  entry: { flexGrow: 1, padding: 16, gap: 12 },
  smallEntry: { flexDirection: "row", alignItems: "center", paddingVertical: 12 },
  text: { gap: 4 },
  badge: { width: 40, height: 40, borderRadius: 14, justifyContent: "center", alignItems: "center" },
  film: { flexDirection: "row", alignItems: "center", padding: 12, gap: 12 },
  poster: {
    width: "32%",
    maxWidth: 160,
    aspectRatio: 1.45,
    borderRadius: 12,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  play: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: "rgba(0,0,0,0.64)",
    alignItems: "center",
    justifyContent: "center",
  },
});
