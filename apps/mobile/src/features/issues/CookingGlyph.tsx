import { View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useTheme } from "@/ui";

export function CookingGlyph({ size = 24, color }: { size?: number; color?: string }) {
  const { colors } = useTheme();
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" accessible={false}>
      <Path
        d="M12 2C13 6 8 7 9 11L6 8C4 10 3 12 3 14A9 8 0 0 0 21 14C21 9 17 5 12 2Z M10 13L8 15L10 17 M14 13L16 15L14 17"
        stroke={color ?? colors.greenText}
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function CookingMark() {
  const { colors } = useTheme();
  return (
    <View
      style={{
        width: 40,
        height: 40,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 12,
        backgroundColor: colors.chosen,
      }}
    >
      <CookingGlyph />
    </View>
  );
}
