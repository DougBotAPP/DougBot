import { type Href, Link } from "expo-router";
import { type ComponentProps, memo, type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, View } from "react-native";
import { useHeldMenu } from "@/ui/held-menu";
import { QUICK_REACTIONS } from "./logic";
import { type MessageActionsContext, useMessageActions } from "./sheets";

/** The system's symbol beside a menu action. */
export type MenuSymbol = NonNullable<ComponentProps<typeof Link.MenuAction>["icon"]>;

/** A menu action: its words, the system's symbol beside them, and what it does. */
export interface MenuItem {
  key: string;
  label: string;
  icon?: MenuSymbol | undefined;
  destructive?: boolean | undefined;
  onPress: () => void;
}

const noop = () => {};

/** Stable signature of the rendered menu groups so `Actions` only pushes updates when the visible menu changes. */
export function menuGroupsSignature(
  groups: readonly (readonly Pick<MenuItem, "key" | "label" | "icon" | "destructive">[])[],
): string {
  let out = "";
  for (let gi = 0; gi < groups.length; gi++) {
    if (gi > 0) out += "\x1e";
    const group = groups[gi];
    if (!group) continue;
    for (let ai = 0; ai < group.length; ai++) {
      if (ai > 0) out += "\x1f";
      const item = group[ai];
      if (!item) continue;
      out += `${item.key}\x1d${item.label}\x1d${item.icon ?? ""}\x1d${item.destructive ? "1" : "0"}`;
    }
  }
  return out;
}

/** The reactions as one palette row, then the actions in groups: what `Link.Menu` holds for a message. */
interface MenuContent {
  react: (emoji: string) => void;
  groups: MenuItem[][];
}

/**
 * The message's actions read while its row is held (`useMessageActions`: queries, mutations), handed up only when the
 * visible menu groups change. Latest handlers live in a ref so unchanged re-renders trigger zero `setContent` commits
 * while still running the freshest callbacks.
 */
const Actions = memo(function Actions({
  context,
  onContent,
}: {
  context: MessageActionsContext;
  onContent: (content: MenuContent) => void;
}) {
  // The system closes its menu by itself: nothing to close before an action.
  const { react, groups } = useMessageActions(context, noop);
  const latestRef = useRef<{ react: (emoji: string) => void; pressById: Map<string, () => void> }>({
    react: noop,
    pressById: new Map(),
  });
  latestRef.current.react = react;
  const pressById = new Map<string, () => void>();
  const nextGroups: MenuItem[][] = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    if (!group || group.length === 0) continue;
    const groupIndex = nextGroups.length;
    nextGroups.push(
      group.map((a) => {
        const id = `${groupIndex}:${a.key}`;
        pressById.set(id, a.onPress ?? noop);
        return {
          key: a.key,
          label: a.label,
          icon: a.symbol,
          destructive: a.danger,
          onPress: () => latestRef.current.pressById.get(id)?.(),
        };
      }),
    );
  }
  latestRef.current.pressById = pressById;
  const stableReact = useCallback((emoji: string) => latestRef.current.react(emoji), []);
  const sig = menuGroupsSignature(nextGroups);
  const lastSigRef = useRef<string | null>(null);
  const pendingRef = useRef<MenuItem[][]>(nextGroups);
  pendingRef.current = nextGroups;
  useLayoutEffect(() => {
    if (lastSigRef.current === sig) return;
    lastSigRef.current = sig;
    onContent({ react: stableReact, groups: pendingRef.current });
  }, [sig, onContent, stableReact]);
  return null;
});

const IosMessageMenuFor = memo(function IosMessageMenuFor({
  context,
  href,
  children,
}: {
  context: MessageActionsContext;
  href: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [held, hold] = useHeldMenu();
  const [content, setContent] = useState<MenuContent | null>(null);
  return (
    <View onTouchStart={hold}>
      <Link href={href as Href} asChild onPress={(e) => e.preventDefault()}>
        <Link.Trigger>{children}</Link.Trigger>
        {/* Always there, empty until held: the link changes its own shape with and without a menu. */}
        <Link.Menu>
          {content ? (
            <Link.Menu title={t("mobile.chat.react")} palette inline>
              {QUICK_REACTIONS.map((emoji) => (
                <Link.MenuAction key={emoji} onPress={() => content.react(emoji)}>
                  {emoji}
                </Link.MenuAction>
              ))}
            </Link.Menu>
          ) : null}
          {(content?.groups ?? []).map((group) => (
            <Link.Menu key={group[0]?.key ?? ""} inline>
              {group.map((it) => (
                <Link.MenuAction
                  key={it.key}
                  {...(it.icon ? { icon: it.icon } : {})}
                  {...(it.destructive ? { destructive: true } : {})}
                  onPress={it.onPress}
                >
                  {it.label}
                </Link.MenuAction>
              ))}
            </Link.Menu>
          ))}
        </Link.Menu>
      </Link>
      {held ? <Actions context={context} onContent={setContent} /> : null}
    </View>
  );
});

/**
 * A message's row under the system's context menu (iOS), with the same actions as the app's sheet
 * (`useMessageActions`): hold it and the platform lifts the row, dims the rest and shows the reactions as a palette,
 * then the actions in groups. No tap goes anywhere: the row's own link is kept from navigating (`href` is the
 * message's own place), so the menu is the one thing the hold adds. Where the platform has no such menu (Android), the
 * row is handed back as it is and its long press opens the app's sheet.
 *
 * The actions are drawn when a finger lands on the row, half a second before the system asks for them, and not with
 * the row: about twenty native views each, they were a third of what opening a conversation drew and nobody saw them
 * (docs/adr/doug-0154-mobile-chat-fast-scroll.md, addendum of 2026-12-22). A screen reader opens the menu with no
 * touch, so with one on they are there from the start.
 */
export const MessageMenuFor = memo(function MessageMenuFor(props: {
  context: MessageActionsContext;
  href: string;
  children: ReactNode;
}) {
  if (Platform.OS !== "ios") return <>{props.children}</>;
  return <IosMessageMenuFor {...props} />;
});
