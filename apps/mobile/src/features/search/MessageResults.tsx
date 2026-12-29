import type { SearchHit } from "@dougbot/client";
import { searchHitText } from "@dougbot/client/lib/message-body";
import { useSearchContext } from "@dougbot/client/lib/search-context";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { Button, GROUPED_ROW, GroupedList, Text } from "@/ui";
import { useOpenMotion } from "@/ui/motion/light";
import { Face, WithFaceDirectory } from "../shared/Face";
import { useOrgId, useWhen } from "../shared/hooks";
import { previewOf } from "../shared/logic";
import { ActionRow, Tile } from "../shared/parts";

/** One size for every result's face or tile, in the search tab and in a conversation's search. */
export const RESULT_LEAD = 32;

export function MessageResults({
  hits,
  terms,
  channelName,
  onPick,
}: {
  hits: SearchHit[];
  terms: readonly string[];
  channelName?: (id: string | undefined) => string | undefined;
  onPick: (hit: SearchHit) => void;
}) {
  const { t } = useTranslation();
  const when = useWhen();
  return (
    <WithFaceDirectory>
      <GroupedList>
        {hits.map((hit) => {
          const where = channelName?.(hit.channelIds[0]);
          const jump = () => onPick(hit);
          const row = (
            <ActionRow
              key={hit.sourceId}
              leading={
                hit.author ? (
                  <Face who={hit.author} size={RESULT_LEAD} live={false} />
                ) : (
                  <Tile icon="chat" size={RESULT_LEAD} />
                )
              }
              item={{
                key: hit.sourceId,
                label: previewOf(searchHitText(t, hit) || hit.title),
                marks: terms,
                hint: [
                  hit.author?.name,
                  where ? t("mobile.chats.waitIn", { where: `#${where}` }) : null,
                  when.short(hit.createdAt),
                ]
                  .filter(Boolean)
                  .join(" · "),
                onPress: jump,
              }}
            />
          );
          return hit.messageId && hit.channelIds[0] ? (
            <MessageContext key={hit.sourceId} hit={hit} jump={jump}>
              {row}
            </MessageContext>
          ) : (
            row
          );
        })}
      </GroupedList>
    </WithFaceDirectory>
  );
}

function MessageContext({ hit, jump, children }: { hit: SearchHit; jump: () => void; children: ReactNode }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const expand = useCallback(() => setExpanded(true), []);
  const collapse = useCallback(() => setExpanded(false), []);
  if (expanded) {
    return (
      <ExpandedContext hit={hit} jump={jump} onCollapse={collapse}>
        {children}
      </ExpandedContext>
    );
  }
  return (
    <View>
      {children}
      <View style={styles.actions}>
        <Button variant="secondary" size="sm" label={t("searchPage.context.show")} onPress={expand} />
        <Button variant="secondary" size="sm" label={t("searchPage.panel.jump")} onPress={jump} />
      </View>
    </View>
  );
}

/** Mounts `useSearchContext` (its TanStack Query observer) only while this hit is expanded. */
function ExpandedContext({
  hit,
  jump,
  onCollapse,
  children,
}: {
  hit: SearchHit;
  jump: () => void;
  onCollapse: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const context = useSearchContext(t, useOrgId(), hit);
  const started = useRef(false);
  useEffect(() => {
    if (!started.current && !context.expanded) {
      started.current = true;
      context.toggle();
    }
  }, [context]);
  const motion = useOpenMotion();
  const status = context.expanded ? context.status : t("common.loading");
  const neighbour = (line: typeof context.before) =>
    line && (
      <Animated.View entering={motion.in} exiting={motion.out} style={styles.line}>
        <Text variant="subhead" tone="muted">
          {line.name ? (
            <Text variant="subhead" tone="muted" style={styles.name}>
              {line.name}{" "}
            </Text>
          ) : null}
          {line.text}
        </Text>
      </Animated.View>
    );
  return (
    <Animated.View layout={motion.slide}>
      {neighbour(context.before)}
      {children}
      {neighbour(context.after)}
      {status ? (
        <Text variant="subhead" tone="muted" accessibilityLiveRegion="polite" style={styles.line}>
          {status}
        </Text>
      ) : null}
      <View style={styles.actions}>
        <Button variant="secondary" size="sm" label={t("searchPage.context.hide")} onPress={onCollapse} />
        {context.retry ? (
          <Button variant="secondary" size="sm" label={t("common.retry")} onPress={context.retry} />
        ) : null}
        <Button variant="secondary" size="sm" label={t("searchPage.panel.jump")} onPress={jump} />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  line: { paddingHorizontal: GROUPED_ROW.padX, paddingVertical: GROUPED_ROW.padY },
  name: { fontWeight: "600" },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: GROUPED_ROW.padX,
    paddingBottom: GROUPED_ROW.padY,
  },
});
