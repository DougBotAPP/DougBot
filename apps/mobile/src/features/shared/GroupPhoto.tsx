import { GROUP_FACES } from "@dougbot/client/lib/group-faces";
import { Image } from "expo-image";
import { useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { appHeaders, lastCookie } from "@/lib/auth";
import { photoSource } from "@/lib/photo";
import { serverUrl } from "@/lib/server";
import { useTheme } from "@/ui/theme";
import { Face } from "./Face";
import { groupFaceSize } from "./logic";
import { Tile } from "./parts";

/** The two agents chosen by `groupFaces` for a group without a photo. */
export type GroupFace = { type: string; id: string };

/**
 * A group's face (this fork's channel photo, `channels.icon`: `/api/app/channel-icons/…`): a circle, as on the web, on
 * the stage's color with a thin ring. Without a photo, or when it fails, two of its faces (the redesign's `.pair`,
 * docs/adr/doug-0057-redesign-vidro-celular.md; `groupFaces` picks them: two agents), else the "#" tile.
 */
export function GroupPhoto({
  icon,
  size,
  faces,
}: {
  icon?: string | null | undefined;
  size: number;
  /** Two of the group's agents (`groupFaces`) stand in for a missing photo; fewer draw the "#". */
  faces?: readonly GroupFace[] | undefined;
}) {
  const { colors } = useTheme();
  const source = useMemo(() => photoSource(icon ?? null, serverUrl(), appHeaders(lastCookie())), [icon]);
  const [failed, setFailed] = useState(false);
  // Reset error state across FlashList/LegendList row recycling when the group photo changes.
  useEffect(() => {
    if (source?.uri) setFailed(false);
  }, [source?.uri]);
  // Two faces or none: one alone reads as a conversation with that one (`groupFaces`).
  if ((!source || failed) && faces && faces.length >= GROUP_FACES) return <FacePair faces={faces} size={size} />;
  if (!source || failed) return <Tile icon="hash" size={size} />;
  return (
    <View
      style={[
        styles.ring,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          borderColor: colors.glassEdge,
          backgroundColor: colors.sunken,
        },
      ]}
    >
      <Image
        source={source}
        cachePolicy="memory-disk"
        recyclingKey={source.uri}
        transition={0}
        contentFit="cover"
        onError={() => setFailed(true)}
        style={{ width: size, height: size, borderRadius: size / 2 }}
        accessibilityIgnoresInvertColors
      />
    </View>
  );
}

/** Opposite corners leave the background visible between the bots, even on a highlighted row. */
export function FacePair({ faces, size }: { faces: readonly GroupFace[]; size: number }) {
  const [first, second] = faces;
  if (!first || !second) return null;
  const each = groupFaceSize(size);
  return (
    <View
      style={{ width: size, height: size }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={styles.first}>
        <Face who={first} size={each} />
      </View>
      <View style={styles.second}>
        <Face who={second} size={each} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  first: { position: "absolute", left: 0, top: 0 },
  second: { position: "absolute", right: 0, bottom: 0 },
  ring: { overflow: "hidden", borderWidth: StyleSheet.hairlineWidth },
});
