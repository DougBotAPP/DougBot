import { Pressable } from "react-native";
import { Icon, Text, useTheme } from "@/ui";
export function Choice({
  label,
  active,
  choose,
  disabled,
}: {
  label: string;
  active: boolean;
  choose: () => void;
  disabled?: boolean;
}) {
  const { colors: c } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active, disabled: !!disabled }}
      disabled={disabled}
      onPress={choose}
      style={({ pressed }) => [
        {
          borderWidth: 1,
          borderRadius: 16,
          paddingHorizontal: 12,
          minHeight: 44,
          alignItems: "center",
          flexDirection: "row",
          gap: 6,
        },
        {
          opacity: pressed ? 0.6 : 1,
          backgroundColor: active ? c.raised : c.bg,
          borderColor: active ? c.greenText : c.line,
        },
      ]}
    >
      {active && <Icon name="check" size={14} color={c.greenText} />}
      <Text variant="footnote" style={{ flexShrink: 1, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}
