import { type MediaGenerationView, modelBrand, useApi } from "@dougbot/client";
import { Image } from "expo-image";
import { createVideoPlayer, type VideoSource, type VideoThumbnail } from "expo-video";
import { memo, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from "react-native";
import { Icon, ProviderLogo, type ProviderLogoProps, Text } from "@/ui";
import { ownSource } from "../review/media";
import { useColors, useOrgId } from "../shared/hooks";
import { brandLogoId, tileLook } from "./logic";
import { createPosterCache } from "./poster-cache";
import { useMediaWords } from "./words";

export { createPosterCache, type PosterCache, type Releasable } from "./poster-cache";

const POSTER_MAX_PX = 320;
const posterCache = createPosterCache<VideoThumbnail>();
const inflightPosters = new Map<string, Promise<VideoThumbnail | null>>();
const queuedWaiters = new Map<string, number>();
let posterQueue: Promise<void> = Promise.resolve();

function loadPosterFrame(key: string, source: VideoSource): Promise<VideoThumbnail | null> {
  const cached = posterCache.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = inflightPosters.get(key);
  if (existing) return existing;

  const task = new Promise<VideoThumbnail | null>((resolve) => {
    posterQueue = posterQueue.then(async () => {
      const hit = posterCache.get(key);
      if (hit) {
        resolve(hit);
        return;
      }
      if ((queuedWaiters.get(key) ?? 0) <= 0) {
        resolve(null);
        return;
      }
      let player: ReturnType<typeof createVideoPlayer> | null = null;
      try {
        player = createVideoPlayer(source);
        const [frame] = await player.generateThumbnailsAsync([0], {
          maxWidth: POSTER_MAX_PX,
          maxHeight: POSTER_MAX_PX,
        });
        if (frame) {
          posterCache.set(key, frame);
          resolve(frame);
        } else {
          resolve(null);
        }
      } catch {
        resolve(null);
      } finally {
        try {
          player?.release();
        } catch {
          // Ignore already-released player.
        }
      }
    });
  }).finally(() => {
    inflightPosters.delete(key);
  });

  inflightPosters.set(key, task);
  return task;
}

/** The maker's logo beside a model's name, as the web's picker shows it (`ModelMark`). */
export function ModelLogo({
  id,
  label,
  brand,
  size = "chip",
}: {
  id: string;
  label: string;
  /** The catalog's brand (v2), read before the id and the label. */
  brand?: string;
  size?: ProviderLogoProps["size"];
}) {
  return <ProviderLogo id={brandLogoId(modelBrand(brand, id, label), label)} size={size} />;
}

/**
 * One generation in the gallery, a square: the picture (its tile-sized copy), a video's first frame with a play mark,
 * or its state while it runs or after it failed. A tap opens the generation's screen.
 */
export const GenerationTile = memo(function GenerationTile({
  g,
  side,
  onPress,
}: {
  g: MediaGenerationView;
  side: number;
  onPress: () => void;
}) {
  const w = useMediaWords();
  const c = useColors();
  const look = tileLook(g);
  const label =
    look === "image" ? w.openImage(g.prompt) : look === "video" ? w.openVideo(g.prompt) : w.openGeneration(g.prompt);
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.tile,
        { width: side, height: side, backgroundColor: c.sunken },
        pressed && styles.pressed,
      ]}
    >
      {look === "image" && g.artifactId ? <Picture artifactId={g.artifactId} /> : null}
      {look === "video" && g.artifactId ? <Poster artifactId={g.artifactId} /> : null}
      {look === "running" || look === "failed" ? (
        <View style={styles.state}>
          {look === "running" ? <ActivityIndicator color={c.muted} /> : <Icon name="x" size={18} color={c.danger} />}
          <Text variant="caption" tone={look === "failed" ? "danger" : "muted"} numberOfLines={2} style={styles.center}>
            {look === "running" ? w.running : w.failedShort}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
});

function Picture({ artifactId }: { artifactId: string }) {
  const api = useApi();
  const orgId = useOrgId();
  const url = api.artifacts.pictureUrl(orgId, artifactId, { size: "tile" });
  const source = useMemo(() => ownSource(url), [url]);
  return (
    <Image
      source={source}
      style={StyleSheet.absoluteFill}
      contentFit="cover"
      transition={150}
      recyclingKey={artifactId}
    />
  );
}

/**
 * A video's first frame: extracted one at a time via a transient player and cached in a bounded LRU so scrolling
 * galleries never hold simultaneous hardware video decoders.
 */
function Poster({ artifactId }: { artifactId: string }) {
  const api = useApi();
  const orgId = useOrgId();
  const url = api.artifacts.fileUrl(orgId, artifactId);
  const source = useMemo(() => ownSource(url), [url]);
  const [thumb, setThumb] = useState<VideoThumbnail | null>(() => posterCache.get(url) ?? null);

  useEffect(() => {
    if (Platform.OS === "web") return;
    const hit = posterCache.get(url);
    if (hit) {
      setThumb(hit);
      return;
    }
    setThumb(null);
    let alive = true;
    queuedWaiters.set(url, (queuedWaiters.get(url) ?? 0) + 1);
    void loadPosterFrame(url, source).then((frame) => {
      if (alive && frame) setThumb(frame);
    });
    return () => {
      alive = false;
      const next = (queuedWaiters.get(url) ?? 1) - 1;
      if (next <= 0) queuedWaiters.delete(url);
      else queuedWaiters.set(url, next);
    };
  }, [url, source]);

  return (
    <>
      {thumb ? (
        <Image
          source={thumb}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          transition={150}
          recyclingKey={artifactId}
        />
      ) : (
        <View style={[StyleSheet.absoluteFill, styles.posterPlaceholder]} />
      )}
      <View style={styles.play} pointerEvents="none">
        <Icon name="play" size={14} color="#fff" />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  tile: { borderRadius: 8, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.7 },
  state: { alignItems: "center", justifyContent: "center", gap: 6, padding: 8 },
  center: { textAlign: "center" },
  posterPlaceholder: { backgroundColor: "rgba(0,0,0,0.18)" },
  // The play mark on a dark disc, legible on any frame.
  play: {
    position: "absolute",
    right: 6,
    bottom: 6,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
  },
});
