import { canTalk } from "@dougbot/client/lib/audience";
import { firstName } from "@dougbot/client/lib/format";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { dayPart } from "@dougbot/client/lib/welcome";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { Icon, type IconName, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";
import { router } from "@/ui/navigation";
import { PressScale } from "@/ui/PressScale";
import { PaneWidth, usePane } from "@/ui/pane";
import { PAGE_X, SCREEN_X } from "@/ui/rhythm";
import { HomeWidgets } from "../home/HomeWidgets";
import { useOpenDm } from "../new/useOpenDm";
import { AgentFace } from "../shared/Face";
import { useDirectory } from "../shared/hooks";
import { useWaitingCount } from "../shared/queries";
import { useMyFace } from "../shared/tabHeader";
import { TabScreen } from "../shell/TabScreen";

/** As wide as its cards read well: past it they stand in the middle of the page. */
const HOME_WIDTH = 640;
const GAP = 12;

/**
 * The page while nothing is open on it, beside the column (docs/adr/doug-0237-big-screens.md): the greeting the
 * person's widgets, and the two ways to start.
 */
export function WideHome() {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const pane = usePane();
  const width = Math.min(HOME_WIDTH, pane.width);
  const me = useMyFace();
  const waiting = useWaitingCount();
  const doug = rightHandOf(useDirectory().agents);
  const openDm = useOpenDm();
  const newChat = t("mobile.find.action.newConversation");
  const inner = width - 2 * SCREEN_X;
  const tile = doug && canTalk(doug) ? (inner - GAP) / 2 : inner;
  return (
    <TabScreen
      title={t(`home.greeting.${dayPart(new Date().getHours())}`, { name: firstName(me.name) })}
      large
      noSearch
      centred={width}
    >
      <PaneWidth width={width}>
        {/* What waits is on the widgets right under it: said in words only when nothing does. */}
        {waiting === 0 ? <RNText style={[styles.summary, { color: ink.ink2 }]}>{t("home.summary.calm")}</RNText> : null}
        <HomeWidgets />
        <View style={styles.tiles}>
          {doug && canTalk(doug) ? (
            <StartTile
              label={doug.name}
              mark={<AgentFace agentId={doug.id} size={36} />}
              width={tile}
              onPress={() => void openDm({ agentId: doug.id })}
            />
          ) : null}
          <StartTile label={newChat} icon="plus" width={tile} onPress={() => router.push("/new-chat")} />
        </View>
      </PaneWidth>
    </TabScreen>
  );
}

function StartTile({
  label,
  icon,
  mark,
  width,
  onPress,
}: {
  label: string;
  icon?: IconName | undefined;
  mark?: ReactNode;
  width: number;
  onPress: () => void;
}) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  return (
    <PressScale onPress={onPress} accessibilityRole="button" accessibilityLabel={label} style={{ width }}>
      <GlassCard radius={22} style={styles.tile}>
        <View style={styles.glyph}>{mark ?? (icon ? <Icon name={icon} size={20} color={ink.ink} /> : null)}</View>
        <RNText maxFontSizeMultiplier={2} style={[styles.label, { color: ink.ink }]}>
          {label}
        </RNText>
      </GlassCard>
    </PressScale>
  );
}

const styles = StyleSheet.create({
  summary: {
    paddingHorizontal: PAGE_X,
    paddingBottom: 16,
    fontFamily: DB_FONTES.texto400,
    fontSize: 15,
    lineHeight: 20,
  },
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: GAP, paddingHorizontal: SCREEN_X, paddingTop: 16 },
  tile: { padding: 16, gap: 12, minHeight: 112, justifyContent: "space-between" },
  glyph: { height: 36, alignItems: "flex-start", justifyContent: "center" },
  label: { fontFamily: DB_FONTES.titulo700, fontSize: 15, lineHeight: 20 },
});
