import { LegendList, type LegendListRenderItemProps } from "@legendapp/list/react-native";
import { type EventSubscription, requireOptionalNativeModule } from "expo";
import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, Platform, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { Icon, PressScale, SkeletonList, Text } from "@/ui";
import { ConversationRowView } from "../chats/ConversationRowView";
import type { ConversationRow } from "../chats/logic";
import { ChatsRowEnvHost } from "../chats/row-env-host";
import { useColors } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { useConversations } from "../shared/queries";
import { useSheet } from "../shared/SheetHost";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { FoldSession } from "./FoldSession";
import type { Posture } from "./fold-layout";

const tracker =
  Platform.OS === "android" || Platform.OS === "ios"
    ? requireOptionalNativeModule<{
        addListener: (event: "change", listener: (event: Posture) => void) => EventSubscription;
      }>("DougFold")
    : null;
// Both emit the current posture only when the first observer subscribes.
// A second conversation must also see a hinge that has not moved.
const flat: Posture = { axis: "flat", start: 0, end: 0 };
let current = flat;
let subscription: EventSubscription | undefined;
const observers = new Set<() => void>();
function subscribe(notify: () => void) {
  observers.add(notify);
  if (!subscription)
    subscription = tracker?.addListener("change", (next) => {
      current = next;
      for (const listener of observers) listener();
    });
  return () => {
    observers.delete(notify);
    if (observers.size === 0) {
      subscription?.remove();
      subscription = undefined;
      current = flat;
    }
  };
}
const snapshot = () => current;
export function usePosture() {
  const typing = useKeyboardState((state) => state.isVisible);
  const fold = useSyncExternalStore(subscribe, snapshot, snapshot);
  const menu = useFoldMenu();
  const [showList, setList] = useState(false);
  useEffect(() => {
    if (typing) setList(false);
  }, [typing]);
  return { fold, typing, ...menu, showList, setList };
}

export function useFoldMenu(openDoug?: () => void) {
  const { t } = useTranslation();
  const { choice, choose } = useContext(FoldSession);
  const label = t("mobile.fold.layout");
  const sheet = useSheet();
  const c = useColors();
  const pick = () =>
    sheet.open(
      <>
        <SheetTitle title={label} />
        {(["auto", "table", "single"] as const).map((value) => {
          const title = t(`mobile.fold.${value}`);
          return (
            <PressScale
              key={value}
              fill={false}
              accessibilityRole="radio"
              accessibilityState={{ checked: value === choice }}
              accessibilityLabel={title}
              contentStyle={{ flexDirection: "row", alignItems: "center", minHeight: 48, paddingHorizontal: 16 }}
              onPress={() =>
                sheet.close(() => {
                  choose(value);
                  if (value === "table") Keyboard.dismiss();
                })
              }
            >
              <Text style={{ flex: 1 }}>{title}</Text>
              {value === choice ? <Icon name="check" size={20} color={c.greenText} /> : null}
            </PressScale>
          );
        })}
        {openDoug ? (
          <PressScale
            fill={false}
            accessibilityRole="button"
            accessibilityLabel={t("mobile.fold.openDoug")}
            contentStyle={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 16 }}
            onPress={() =>
              sheet.close(() => {
                choose("table");
                Keyboard.dismiss();
                openDoug();
              })
            }
          >
            <Text style={{ color: c.greenText }}>{t("mobile.fold.openDoug")}</Text>
          </PressScale>
        ) : null}
      </>,
    );
  return { choice, label, pick };
}

const FOLD_ROW_HEIGHT = 62;

export function FoldList({
  channelId,
  threadId,
  missions,
}: {
  channelId: string;
  threadId: string | null;
  missions: boolean;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const list = useConversations();
  const rows = useMemo(() => list.rows.filter((r) => !missions || r.kind === "mission"), [list.rows, missions]);
  const extraData = useMemo(
    () => ({ channelId, threadId, greenText: c.greenText, line: c.line }),
    [channelId, threadId, c.greenText, c.line],
  );
  const renderRow = useCallback(
    ({ item: row, index: i }: LegendListRenderItemProps<ConversationRow>) => {
      const selected = row.channelId === channelId && ("threadId" in row ? row.threadId : null) === threadId;
      return (
        <View
          accessibilityState={{ selected }}
          style={{
            borderLeftWidth: 4,
            borderLeftColor: selected ? c.greenText : "transparent",
            backgroundColor: selected ? c.line : "transparent",
          }}
          pointerEvents={selected ? "none" : "auto"}
        >
          <ConversationRowView row={row} live={i < 8} />
        </View>
      );
    },
    [channelId, threadId, c.greenText, c.line],
  );
  return (
    <ChatsRowEnvHost>
      <LegendList
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: 16 }}
        data={list.loading || list.failed ? [] : rows}
        keyExtractor={(r) => r.key}
        renderItem={renderRow}
        estimatedItemSize={FOLD_ROW_HEIGHT}
        recycleItems
        extraData={extraData}
        ListEmptyComponent={
          list.loading ? (
            <SkeletonList convo rows={3} />
          ) : list.failed ? (
            <RetryLine onRetry={() => void list.refetch()} />
          ) : (
            <Text style={{ padding: 16 }}>{t("mobile.missions.emptyTitle")}</Text>
          )
        }
      />
    </ChatsRowEnvHost>
  );
}

export function FoldTabs({ showList, setList }: { showList: boolean; setList: (v: boolean) => void }) {
  const { t } = useTranslation();
  const c = useColors();
  return (
    <View style={{ flexDirection: "row", paddingHorizontal: 16, gap: 16 }}>
      {[false, true].map((value) => {
        const label = value ? t("missions.title") : t("mobile.fold.reply");
        return (
          <PressScale
            key={String(value)}
            fill={false}
            accessibilityRole="tab"
            accessibilityState={{ selected: showList === value }}
            accessibilityLabel={label}
            contentStyle={{
              minHeight: 44,
              justifyContent: "center",
              borderBottomWidth: 2,
              borderBottomColor: showList === value ? c.greenText : "transparent",
            }}
            onPress={() => setList(value)}
          >
            <Text variant="subhead" style={{ color: showList === value ? c.greenText : c.muted, fontWeight: "600" }}>
              {label}
            </Text>
          </PressScale>
        );
      })}
    </View>
  );
}
