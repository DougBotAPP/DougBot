import { initialsOf } from "@dougbot/tokens/names";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { memo, useEffect, useState } from "react";
import { Text as RNText } from "react-native";
import type { PhotoSource } from "@/lib/photo";
import { useTheme } from "@/ui/theme";
import { initialText } from "@/ui/type-scale";

export interface PersonAvatarProps {
  name: string;
  size: number;
  /** The person's photo; while it loads, or if it fails, the initial shows. */
  photo?: PhotoSource | null;
  /** The tile's corner. Default 30% of the side; `size / 2` inside a fully round pill. */
  radius?: number;
}

const DARK_GRADIENT = ["#3a3a37", "#2a2a28"] as const;
const LIGHT_GRADIENT = ["#e9e9e5", "#d4d4cf"] as const;
const GRADIENT_START = { x: 0.3, y: 0 } as const;
const GRADIENT_END = { x: 0.7, y: 1 } as const;
const DARK_FALLBACK_BG = "#323230";
const LIGHT_FALLBACK_BG = "#dfdfd9";

/**
 * A person: their photo, or a neutral tile with the first letter (agents are the ones with color). The web's tile
 * shape for everyone: a rounded square, radius 30% of the side, as the agents' own. The photo is cached in memory and
 * on disk (its address changes with its content) and drawn at once, with no fade: a face seen in every list must not
 * flicker in each time a row comes back.
 */
export const PersonAvatar = memo(function PersonAvatar({ name, size, photo, radius = size * 0.3 }: PersonAvatarProps) {
  const { scheme } = useTheme();
  const dark = scheme === "dark";
  const [failed, setFailed] = useState(false);
  const uri = photo?.uri;
  // A new photo gets a new chance.
  useEffect(() => {
    if (uri) setFailed(false);
  }, [uri]);
  if (photo && !failed) {
    const bg = dark ? DARK_FALLBACK_BG : LIGHT_FALLBACK_BG;
    return (
      <Image
        source={photo}
        cachePolicy="memory-disk"
        recyclingKey={photo.uri}
        transition={0}
        contentFit="cover"
        onError={() => setFailed(true)}
        style={{ width: size, height: size, borderRadius: radius, backgroundColor: bg }}
        accessible
        accessibilityRole="image"
        accessibilityLabel={name}
        accessibilityIgnoresInvertColors
      />
    );
  }
  // The first of the web's initials: an emoji before the name gives way to it, and no character is cut in half.
  const initial = Array.from(initialsOf(name))[0] ?? "?";
  return (
    <LinearGradient
      colors={dark ? DARK_GRADIENT : LIGHT_GRADIENT}
      start={GRADIENT_START}
      end={GRADIENT_END}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
      accessible
      accessibilityRole="image"
      accessibilityLabel={name}
    >
      <RNText
        allowFontScaling={false}
        style={{ ...initialText(size), fontWeight: "600", color: dark ? "#efefec" : "#2a2a28" }}
      >
        {initial}
      </RNText>
    </LinearGradient>
  );
});
