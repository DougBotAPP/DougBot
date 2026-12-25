import { useSetChatPrefs } from "@dougbot/client";
import { ACCENTS, accentColors, PALETTES, paletteColors } from "@dougbot/client/lib/appearance";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { GROUPED_ROW, GroupedList, GroupedRow, Icon, PressScale, Text, TOUCH, useTheme, useToast } from "@/ui";
import { usePane } from "@/ui/pane";
import { Gap } from "./parts";

/** Present on both ways into settings. The sheet already spaces its rows. */
export function SimpleModeSwitch({ sheet = false }: { sheet?: boolean }) {
  const { t } = useTranslation();
  const { org, orgId } = useOrg();
  const prefs = useSetChatPrefs(orgId);
  const toast = useToast();
  const { scheme } = useTheme();
  const onError = () => toast({ title: t("simpleMode.toggle.failed"), icon: "x" });
  if (org?.chatPrefs === undefined) return null;
  const on = simpleModeOf(org.chatPrefs);
  return (
    <>
      {sheet ? null : <Gap />}
      <GroupedList>
        <GroupedRow
          label={t("places.settings.simpleMode")}
          labelLines={0}
          sub={t("places.settings.simpleModeHelp")}
          subLines={0}
          toggle={on}
          disabled={prefs.isPending}
          onPress={() => prefs.mutate({ simpleMode: !on }, { onError })}
        />
        {on ? (
          <AppearanceOptions
            title={t("appearancePalette.title")}
            current={org.chatPrefs?.palette ?? "default"}
            disabled={prefs.isPending}
            options={PALETTES.map((palette) => ({
              value: palette,
              label: t(`appearancePalette.${palette}`),
              swatch: paletteColors(palette, scheme)?.own,
            }))}
            onChoose={(palette) => prefs.mutate({ palette }, { onError })}
          />
        ) : null}
        <AppearanceOptions
          title={t("appearanceAccent.title")}
          current={org.chatPrefs?.accent ?? "default"}
          disabled={prefs.isPending}
          options={ACCENTS.map((accent) => ({
            value: accent,
            label: t(`appearanceAccent.${accent}`),
            swatch: accentColors(accent, scheme)?.fill,
          }))}
          onChoose={(accent) => prefs.mutate({ accent }, { onError })}
        />
      </GroupedList>
    </>
  );
}

function AppearanceOptions<T extends string>({
  title,
  current,
  disabled,
  options,
  onChoose,
}: {
  title: string;
  current: T;
  disabled: boolean;
  options: { value: T; label: string; swatch: string | undefined }[];
  onChoose: (value: T) => void;
}) {
  const { colors, radius } = useTheme();
  // Even rows of three where there is width for more: the last chips never stretch alone over a row.
  const big = usePane().width >= THREE_WIDE;
  return (
    <View style={styles.group}>
      <Text variant="body">{title}</Text>
      <View style={styles.options} accessibilityRole="radiogroup" accessibilityLabel={title}>
        {options.map(({ value, label, swatch }) => {
          const checked = current === value;
          return (
            <PressScale
              key={value}
              fill={false}
              disabled={disabled}
              accessibilityRole="radio"
              accessibilityLabel={label}
              accessibilityState={{ checked, disabled }}
              onPress={() => {
                if (!checked) onChoose(value);
              }}
              style={[
                styles.option,
                big ? styles.third : null,
                {
                  borderRadius: radius.sm,
                  borderColor: checked ? colors.focusColor : colors.lineStrong,
                  backgroundColor: checked ? colors.chosen : colors.bg,
                },
              ]}
              contentStyle={styles.content}
            >
              {swatch ? (
                <View style={[styles.swatch, { borderColor: colors.lineStrong, backgroundColor: swatch }]} />
              ) : null}
              <Text variant="footnote" style={[styles.name, { color: colors.ink }]}>
                {label}
              </Text>
              {checked ? <Icon name="check" size={16} color={colors.ink} /> : null}
            </PressScale>
          );
        })}
      </View>
    </View>
  );
}

/** Wider than any iPhone in the hand: a big screen's sheet or page. */
const THREE_WIDE = 480;

const styles = StyleSheet.create({
  group: { paddingHorizontal: GROUPED_ROW.padX, paddingVertical: GROUPED_ROW.padY, gap: 8 },
  options: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  option: { borderWidth: 1, maxWidth: "100%", flexGrow: 1 },
  third: { flexBasis: "30%" },
  content: {
    minHeight: TOUCH,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  name: { flexShrink: 1 },
  swatch: { width: 16, height: 16, borderWidth: 1, borderRadius: 8 },
});
