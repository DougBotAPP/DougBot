import { useCookingQueue } from "@dougbot/client";
import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { Icon, Text, useTheme } from "@/ui";
import { useOrgId } from "../shared/hooks";
import { useCookingVisibility } from "../shell/useCookingVisibility";
import { CookingMark } from "./CookingGlyph";

export function CookingEntry({
  project,
  issue,
  home = false,
}: {
  project?: { id: string; name: string } | null;
  issue?: number;
  home?: boolean;
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const { visible } = useCookingVisibility();
  const queue = useCookingQueue(useOrgId(), home && visible);
  if (!visible) return null;
  const count = (queue.data?.items.length ?? 0) + (queue.data?.candidates.length ?? 0);
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() =>
        home
          ? router.navigate("/cook")
          : router.push({
              pathname: "/cooking",
              params: { ...(project ? { project: project.id } : {}), ...(issue ? { issue: String(issue) } : {}) },
            })
      }
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 16,
        paddingVertical: 10,
        minHeight: 52,
        opacity: pressed ? 0.65 : 1,
      })}
    >
      <CookingMark />
      <View style={{ flex: 1 }}>
        <Text style={{ fontWeight: "600", fontSize: 16 }}>{t("missions.cooking.title")}</Text>
        {home ? (
          <Text variant="footnote" tone="ink2">
            {t("mobile.cook.central")}
          </Text>
        ) : (
          <Text variant="footnote" tone="muted">
            {project ? t("mobile.cook.view", { name: project.name }) : t("missions.cooking.chooseProject")}
          </Text>
        )}
      </View>
      {home && count > 0 && <Text tone="muted">{count}</Text>}
      <Icon name="right" size={16} color={c.ink2} />
    </Pressable>
  );
}
