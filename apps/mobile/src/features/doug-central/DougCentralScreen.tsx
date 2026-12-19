import { ApiError, useDougCentral, useDougCentralActivity } from "@dougbot/client";
import { mergeDougCentralOverviews } from "@dougbot/client/lib/doug-central";
import { dougCentralCounts } from "@dougbot/client/lib/doug-central-view";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { Button, Icon, PressScale, SkeletonList, Text, useTheme } from "@/ui";
import { DougLogo } from "@/ui/DougLogo";
import { goBack, router } from "@/ui/navigation";
import { afterScreensClose } from "../server/close-screens";
import { ScreenTopBar } from "../shared/ScreenTopBar";
import { BriefingSheet, RondaButton } from "./Briefing";
import { DispatchResults, type DispatchShown, GlobalCommand } from "./Command";
import { DougChat } from "./DougChat";
import { centralLayout } from "./layout";
import { chatOpens } from "./logic";
import { DougActionsSheet, Roster } from "./Roster";
import { Notice, WorkspacesPickSheet } from "./Sheets";
import { Triage, type TriageTab } from "./Triage";

/** The only source the phone reads today: this account on this server (the web merges the same way). */
const HERE = "here";

/**
 * Doug Central on the phone and the tablet (docs/adr/doug-0212-doug-central.md, addendum of the phone): every
 * workspace's Doug in one screen. At the top the Doug logo, "Doug Central ▾" (to enter a workspace) and the round;
 * then the Dougs in their colors, the triage and, at the foot, one field for all of them. A Doug's conversation opens
 * over the list on a phone and beside it on a tablet lying down (`centralLayout`); `ws` opens on one.
 */
export function DougCentralScreen({ ws }: { ws: string | null }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { setOrgId } = useOrg();
  const overview = useDougCentral({ enabled: true });
  const activity = useDougCentralActivity(true);
  const [chat, setChat] = useState<string | null>(ws);
  const [tab, setTab] = useState<TriageTab>("decisions");
  const [shown, setShown] = useState<DispatchShown | null>(null);
  const [listening, setListening] = useState(false);
  const [picking, setPicking] = useState(false);
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  // A link opened while the screen is up (`/central?ws=…`) moves the conversation to its Doug.
  useEffect(() => {
    if (ws) setChat(ws);
  }, [ws]);

  const merged = useMemo(
    () => (overview.data ? mergeDougCentralOverviews([{ source: HERE, overview: overview.data }]) : null),
    [overview.data],
  );
  const workspaces = merged?.workspaces ?? [];
  const decisions = merged?.decisions ?? [];
  const counts = dougCentralCounts(overview.data, activity.data);
  const chatting = chat ? (workspaces.find((w) => w.orgId === chat) ?? null) : null;
  const layout = centralLayout(width, height, workspaces.length, chatting !== null);

  const back = () => {
    if (chatting && !layout.split) setChat(null);
    else goBack();
  };
  const talk = (orgId: string) => {
    const w = workspaces.find((x) => x.orgId === orgId);
    if (w && chatOpens(w)) setChat(orgId);
    else setActionsFor(orgId);
  };
  // Entering a workspace is the app's own switch: Doug Central closes first, then the workspace opens.
  const enter = (orgId: string) => void afterScreensClose(router, () => setOrgId(orgId));

  const header = (
    <ScreenTopBar
      onBack={back}
      middle={
        <PressScale
          onPress={() => setPicking(true)}
          accessibilityRole="button"
          accessibilityLabel={t("dougCentral.switcher.label")}
          hitSlop={6}
          style={styles.titleButton}
          contentStyle={styles.titleIn}
        >
          <DougLogo size={28} />
          <Text variant="callout" numberOfLines={1} style={styles.title} accessibilityRole="header">
            {t("dougCentral.title")}
          </Text>
          <Icon name="down" size={14} color={colors.muted} />
        </PressScale>
      }
      right={<RondaButton onOpen={() => setListening(true)} />}
    />
  );

  let main: ReactNode;
  if (overview.isPending) {
    main = (
      <View style={styles.state} accessibilityLabel={t("dougCentral.loading")}>
        <SkeletonList rows={4} />
      </View>
    );
  } else if (overview.isError || !overview.data) {
    const missing = overview.error instanceof ApiError && overview.error.status === 404;
    main = (
      <View style={[styles.state, styles.stateCenter]}>
        <Notice
          icon="info"
          tone={missing ? undefined : "danger"}
          text={missing ? t("dougCentral.notOnServer") : t("dougCentral.loadFailed")}
        />
        {missing ? null : (
          <Button variant="secondary" label={t("dougCentral.retry")} onPress={() => void overview.refetch()} />
        )}
      </View>
    );
  } else {
    const list = (
      <View style={styles.master}>
        <ScrollView
          style={styles.grow}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          contentContainerStyle={[styles.scroll, { paddingHorizontal: layout.gutter }]}
        >
          <View style={[styles.column, { width: layout.contentWidth }]}>
            {shown ? (
              <DispatchResults shown={shown} workspaces={workspaces} onOpenChat={talk} onClose={() => setShown(null)} />
            ) : null}
            <Roster
              workspaces={workspaces}
              layout={layout}
              chatting={chatting?.orgId ?? null}
              onTalk={talk}
              onActions={setActionsFor}
            />
            <Triage
              decisions={decisions}
              workspaces={workspaces}
              counts={counts}
              tab={tab}
              onTab={setTab}
              layout={layout}
              onTalk={talk}
            />
          </View>
        </ScrollView>
        <View
          style={[
            styles.command,
            { paddingBottom: Math.max(insets.bottom, 8), paddingHorizontal: layout.gutter - 8 },
            { width: Math.min(layout.contentWidth + 16, width), alignSelf: "center" },
          ]}
        >
          <GlobalCommand workspaces={workspaces} onResults={setShown} />
        </View>
      </View>
    );
    const conversation = chatting ? (
      <View style={[styles.grow, { paddingBottom: Math.max(insets.bottom, 8) }]}>
        <DougChat workspace={chatting} workspaces={workspaces} onSwitch={setChat} onOpenWorkspace={enter} />
      </View>
    ) : null;
    main = layout.split ? (
      <View style={styles.split}>
        <View style={[styles.masterPane, { width: layout.masterWidth, borderRightColor: colors.line }]}>{list}</View>
        {conversation}
      </View>
    ) : (
      (conversation ?? list)
    );
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.bg }]}>
      {header}
      <KeyboardAvoidingView behavior="padding" style={styles.grow}>
        {main}
      </KeyboardAvoidingView>
      <BriefingSheet open={listening} onClose={() => setListening(false)} onGoTo={talk} />
      <WorkspacesPickSheet open={picking} workspaces={workspaces} onEnter={enter} onClose={() => setPicking(false)} />
      <DougActionsSheet
        w={actionsFor ? (workspaces.find((w) => w.orgId === actionsFor) ?? null) : null}
        onClose={() => setActionsFor(null)}
        onTalk={talk}
        onEnter={enter}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  grow: { flex: 1 },
  titleButton: { minHeight: 40, maxWidth: "100%" },
  titleIn: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontWeight: "700", flexShrink: 1 },
  state: { flex: 1, padding: 16, gap: 12 },
  stateCenter: { justifyContent: "center", alignItems: "center" },
  master: { flex: 1 },
  scroll: { paddingTop: 12, paddingBottom: 24, alignItems: "center" },
  column: { gap: 20 },
  command: { paddingTop: 6 },
  split: { flex: 1, flexDirection: "row" },
  masterPane: { borderRightWidth: StyleSheet.hairlineWidth },
});
