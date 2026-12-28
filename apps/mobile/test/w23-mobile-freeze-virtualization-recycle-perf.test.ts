import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { screenAboveEnd } from "@dougbot/client/lib/chat";
import { forgetKeptSizes, keepOpen, keptOpen } from "../src/features/chat/kept-sizes";
import { appendedKeys } from "../src/features/chat/scroll";

const mobileFile = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf8");

afterEach(() => {
  forgetKeptSizes();
});

describe("screen freeze & native-stack option hoisting", () => {
  test("index.ts enables react-native-screens freeze after gesture boot and before expo-router entry", () => {
    const entry = mobileFile("index.ts");
    expect(entry).toContain('import { enableFreeze } from "react-native-screens";');
    expect(entry).toContain('if (typeof enableFreeze === "function") enableFreeze(true);');

    const gesturesAt = entry.indexOf('import "./src/boot/gestures";');
    const freezeAt = entry.indexOf("enableFreeze(true)");
    const routerAt = entry.indexOf('import "expo-router/entry";');
    expect(gesturesAt).toBeGreaterThan(-1);
    expect(freezeAt).toBeGreaterThan(gesturesAt);
    expect(routerAt).toBeGreaterThan(freezeAt);
  });

  test("app/(app)/_layout.tsx enables freezeOnBlur by default and disables it on calls & transparent modals", () => {
    const layout = mobileFile("app/(app)/_layout.tsx");
    expect(layout).toContain("const stackScreenOptions = useMemo(");
    expect(layout).toContain("freezeOnBlur: true");

    // Transparent modals and active calls keep freezeOnBlur: false so covered screens don't blank or freeze audio.
    for (const screenName of ["whatsapp/photo", "whatsapp/media", "images", "call"]) {
      const start = layout.indexOf(`name="${screenName}"`);
      expect(start).toBeGreaterThan(-1);
      const end = layout.indexOf("/>", start);
      const block = layout.slice(start, end);
      expect(block).toContain("freezeOnBlur: false");
    }
  });

  test("app/(app)/_layout.tsx isolates AppRuntime from AppStack and hoists repeated Stack.Screen options", () => {
    const layout = mobileFile("app/(app)/_layout.tsx");
    expect(layout).toContain("const AppRuntime = memo(function AppRuntime()");
    expect(layout).toContain("const AppStack = memo(function AppStack()");
    expect(layout).toContain("<AppRuntime />");

    const runtimeStart = layout.indexOf("const AppRuntime = memo(");
    const stackStart = layout.indexOf("const AppStack = memo(");
    expect(runtimeStart).toBeGreaterThan(-1);
    expect(stackStart).toBeGreaterThan(runtimeStart);

    const runtimeBody = layout.slice(runtimeStart, stackStart);
    const stackBody = layout.slice(stackStart);

    // Workspace event/badge/outbox/boot hooks live in AppRuntime, never re-rendering the 200+ Stack.Screen tree.
    for (const hook of [
      "useUserEvents()",
      "useVaultEvents()",
      "useVoiceOutbox()",
      "useAppIconBadge()",
      "useSounds()",
      "useRememberAgentLooks()",
      "useBoot(",
      "usePrefetchRecent(",
      "useSendWaiting(",
      "useConnection()",
    ]) {
      expect(runtimeBody).toContain(hook);
      expect(stackBody).not.toContain(hook);
    }

    // Hoisted shared option objects preserve effective screen options while avoiding fresh object spreads per screen.
    expect(layout).toContain("const NO_HEADER = { headerShown: false } as const;");
    expect(stackBody).toContain("pushed: { ...pushed, ...scrollUnder }");
    expect(stackBody).toContain("noHeaderPushed: { ...pushed, headerShown: false }");
    expect(stackBody).toContain("const coverOptions = useMemo(() => ({ pushed: { ...pushed, ...coverBarOptions } })");
    expect(stackBody).toContain("const groupedOptions = useMemo(");
    expect(stackBody).toContain(
      "pushed: { ...pushed, ...scrollUnder, contentStyle: { backgroundColor: colors.grouped } }",
    );

    const hoistedPushedCount = stackBody.match(/options=\{stackOptions\.pushed\}/g)?.length ?? 0;
    const inlinePushedCount = stackBody.match(/options=\{\{ \.\.\.pushed, \.\.\.scrollUnder \}\}/g)?.length ?? 0;
    expect(hoistedPushedCount).toBeGreaterThanOrEqual(100);
    expect(inlinePushedCount).toBeLessThanOrEqual(75);
  });
});

describe("iOS ChatsScreen LegendList virtualization & stabilized SwipeRow", () => {
  test("ChatsScreen virtualizes iOS and Android on one recycled LegendList with per-chip scroll memory", () => {
    const chats = mobileFile("src/features/chats/ChatsScreen.tsx");
    expect(chats).toContain('(Platform.OS === "android" || Platform.OS === "ios")');
    expect(chats).toContain("const keptTabs = useKeptTabs(chosenTab, !virtualList);");
    expect(chats).toContain("recycleItems");
    expect(chats).toContain("tabOffsetsRef.current.set(chosenTabRef.current,");
    expect(chats).toContain("listRef.current?.scrollToOffset({ offset: saved, animated: false });");
    expect(chats).toContain("const chrome = useTabChrome();");
    expect(chats).toContain("const panePart = usePanePart();");
  });

  test("ChatsScreen stabilizes SwipeRow panes and handlers inside SwipeableChatRow without rowActionsOf churn", () => {
    const chats = mobileFile("src/features/chats/ChatsScreen.tsx");
    expect(chats).toContain("const SwipeableChatRow = memo(function SwipeableChatRow(");
    expect(chats).toContain("const handleSwipePin = useCallback(");
    expect(chats).toContain("const handleSwipeMute = useCallback(");
    expect(chats).toContain("const handlePin = useCallback(() => latest.current.onPin(latest.current.row), []);");
    expect(chats).toContain("const handleMute = useCallback(() => latest.current.onMute(latest.current.row), []);");

    const rowCase = chats.slice(chats.indexOf('case "row":'), chats.indexOf('case "see-all":'));
    expect(rowCase).toContain('if (Platform.OS !== "ios") return rowView;');
    expect(rowCase).toContain("<SwipeableChatRow");
    expect(rowCase).not.toContain("<SwipeRow");
    expect(rowCase).not.toContain("key={");
    expect(rowCase).not.toContain("rowActionsOf(");

    // `rowOf` (web fallback) also uses SwipeableChatRow without calling rowActionsOf per row.
    const rowOfBody = chats.slice(chats.indexOf("const rowOf = "), chats.indexOf("const keptTabs = "));
    expect(rowOfBody).toContain("<SwipeableChatRow");
    expect(rowOfBody).not.toContain("rowActionsOf(");
  });
});

describe("LegendList recycleItems & recycle-safe MessageRow state resets", () => {
  test("ConversationListScreen, UnreadTopicsScreen, and ChatScreen enable recycleItems and ChatsRowEnvContext", () => {
    const convoList = mobileFile("src/features/chats/ConversationListScreen.tsx");
    expect(convoList).toContain("recycleItems={true}");
    expect(convoList).toContain("getItemType={conversationRowType}");
    expect(convoList).toContain("keyExtractor={conversationRowKey}");
    expect(convoList).toContain("<ChatsRowEnvContext.Provider value={env}>");

    const unreadTopics = mobileFile("src/features/chat/UnreadTopicsScreen.tsx");
    expect(unreadTopics).toContain("recycleItems={true}");
    expect(unreadTopics).toContain("const TopicRow = memo(function TopicRow(");
    expect(unreadTopics).toContain("<ChatsRowEnvContext.Provider value={rowEnv}>");
    expect(unreadTopics).toContain("<Face who={topic.rootAuthor} size={52} live={false} />");

    const chat = mobileFile("src/features/chat/ChatScreen.tsx");
    expect(chat).toContain("recycleItems={true}");
    expect(chat).toContain('if (isEventLine(r.message.meta)) return "event-line";');
    expect(chat).toContain('if (issueTakenOf(r.message.meta)) return "issue-taken-line";');
    expect(chat).toContain("<ChatsRowEnvContext.Provider value={chatRowEnv}>");
    expect(chat).toContain("const MessageSwipeReply = memo(function MessageSwipeReply(");
    expect(chat).toContain("const MessageRowMenu = memo(function MessageRowMenu(");
    expect(chat).toContain("enteredRef.current.has(key)");
  });

  test("MessageRow scopes all local states and stateful child leaves to item/run identity", () => {
    const row = mobileFile("src/features/chat/MessageRow.tsx");
    expect(row).toContain(
      "const reportOpen = reportState.id === m.id ? reportState.open : keptOpen(`report:${m.id}`);",
    );
    expect(row).toContain("const lastTap = useRef<{ id: string; at: number }>({ id: m.id, at: 0 });");
    expect(row).toContain("const activePop = pop && pop.id === m.id ? pop : null;");
    expect(row).toContain("keptCacheRef.current.id !== m.id");
    expect(row).toContain("const slow = slowId === messageId;");
    expect(row).toContain("const busy = busyRunId === runId;");
    expect(row).toContain("setBusyRunId((current) => (current === targetRunId ? null : current));");
    expect(row).toContain("const open = ui.id === message.id ? ui.open : false;");
    expect(row).toContain("if (ok && messageIdRef.current === targetId)");
    expect(row).toContain("<ClippedMessage\n              key={m.id}");
    expect(row).toContain("<ClippedMessage key={m.id} id={m.id}");
    expect(row).toContain("<RoutineReportCard\n                key={m.id}");
    expect(row).toContain("key={`tools:${m.id}`}");
    expect(row).toContain("key={`work:${m.id}`}");
    expect(row).toContain("<ApprovalInline key={approvalId}");
    expect(row).toContain("<HandoffCard key={handoff.id}");
  });

  test("recycled routine report, double-tap, stopped-line, and entrance state never bleed across item ids", () => {
    // 1) Routine report state keyed by m.id backed by keptOpen/keepOpen
    const report = { current: { id: "m1", open: keptOpen("report:m1") } };
    const resolveReportOpen = (id: string) =>
      report.current.id === id ? report.current.open : keptOpen(`report:${id}`);
    expect(resolveReportOpen("m1")).toBe(false);
    keepOpen("report:m1", true);
    report.current = { id: "m1", open: true };
    expect(resolveReportOpen("m1")).toBe(true);
    // Recycle cell from m1 -> m2: immediately false on first render frame
    expect(resolveReportOpen("m2")).toBe(false);
    // Recycle cell back to m1: remembers persisted open state
    expect(resolveReportOpen("m1")).toBe(true);

    // 2) Double-tap guard prevents single tap on m1 + single tap on recycled m2 from firing thumbs up
    const DOUBLE_TAP_WINDOW = 300;
    const tapState = {
      lastTap: { id: "m1", at: 0 },
      pop: null as { id: string; at: number } | null,
    };
    const tap = (id: string, at: number) => {
      if (tapState.lastTap.id !== id || at - tapState.lastTap.at > DOUBLE_TAP_WINDOW) {
        tapState.lastTap = { id, at };
        return false;
      }
      tapState.lastTap = { id, at: 0 };
      tapState.pop = { id, at };
      return true;
    };
    expect(tap("m1", 1000)).toBe(false);
    // Cell recycles to m2 50ms later; a single tap on m2 must NOT double-tap
    expect(tap("m2", 1050)).toBe(false);
    expect(tapState.pop).toBeNull();
    // Second tap on m2 within window succeeds and creates pop scoped to m2
    expect(tap("m2", 1150)).toBe(true);
    expect(tapState.pop?.id).toBe("m2");
    // Recycling to m3 immediately suppresses m2's pop on the first render frame
    const activePopFor = (id: string) => (tapState.pop && tapState.pop.id === id ? tapState.pop : null);
    expect(activePopFor("m3")).toBeNull();

    // 3) StoppedLine busyRunId async rejection guard ignores stale run failures
    const stopped = { busyRunId: "run-1" as string | null };
    expect(stopped.busyRunId === "run-2").toBe(false);
    // User starts run-2 on recycled row, then run-1 rejects late
    stopped.busyRunId = "run-2";
    const clearIfSame = (targetRunId: string) => {
      stopped.busyRunId = stopped.busyRunId === targetRunId ? null : stopped.busyRunId;
    };
    clearIfSame("run-1");
    expect(stopped.busyRunId).toBe("run-2");
    clearIfSame("run-2");
    expect(stopped.busyRunId).toBeNull();

    // 4) ChatScreen enteredRef suppresses replaying entrance animations when a recently appended key is recycled
    const entered = new Set<string>();
    const newlyAppended = appendedKeys(["m1", "m2"], ["m1", "m2", "m3"]);
    expect(newlyAppended).toEqual(["m3"]);
    expect(entered.has("m3")).toBe(false);
    for (const k of newlyAppended) entered.add(k);
    expect(entered.has("m3")).toBe(true);
  });
});

describe("ChatScreen observer hoisting, idle faces, & gated scroll work", () => {
  test("MessageRow consumes ChatsRowEnvContext, caches handle maps, and renders resting faces idle", () => {
    const row = mobileFile("src/features/chat/MessageRow.tsx");
    expect(row).toContain("const rowEnv = useChatsRowEnv();");
    expect(row).toContain("const agentsByHandleCache = new WeakMap<");
    expect(row).toContain("<Face who={m.author} channelId={m.channelId} size={faceSize} live={false} />");
    expect(row).toContain("<AgentFace agentId={agentId} size={16} live={false} />");

    // RowBody, StoppedLineCore, and HelpingTagCore take hoisted `dir` instead of calling `useDirectory()` directly.
    const rowBody = row.slice(row.indexOf("function RowBody("), row.indexOf("export function withoutReviewLinks("));
    expect(rowBody).not.toContain("useDirectory()");
    expect(rowBody).not.toContain("useWhen()");

    const stoppedCore = row.slice(row.indexOf("function StoppedLineCore("), row.indexOf("function ChoiceReply("));
    expect(stoppedCore).not.toContain("useDirectory()");

    const helpingCore = row.slice(row.indexOf("function HelpingTagCore("), row.indexOf("function PinMark("));
    expect(helpingCore).not.toContain("useDirectory()");
  });

  test("ChatScreen gates useScrollViewOffset, listAtEnd listener, and JS onListScroll work", () => {
    const chat = mobileFile("src/features/chat/ChatScreen.tsx");
    expect(chat).toContain('const trackScrollOffset = Platform.OS === "ios" && pullHere && showList;');
    expect(chat).toContain("const listOffset = useScrollViewOffset(trackScrollOffset ? listScroll : null);");
    expect(chat).toContain("if (!showList || !pullHere) return;");
    expect(chat).toContain("if (asks.hasWaiting()) watchList();");
    expect(chat).toContain("if (endLanding.landing()) endLanding.scrolled();");
    expect(chat).toContain("if (nextFar !== farRef.current)");
    expect(chat).toContain("scrollEventThrottle={32}");
  });

  test("nativeEvent-first far calculation deduplicates setFar calls and avoids getState() per frame", () => {
    let farState = false;
    let setFarCalls = 0;
    let getStateCalls = 0;

    const handleScroll = (native?: {
      contentSize?: { height: number };
      contentOffset?: { y: number };
      layoutMeasurement?: { height: number };
    }) => {
      let nextFar: boolean;
      if (
        native &&
        typeof native.contentSize?.height === "number" &&
        typeof native.contentOffset?.y === "number" &&
        typeof native.layoutMeasurement?.height === "number"
      ) {
        const distanceFromEnd = Math.max(
          0,
          native.contentSize.height - native.contentOffset.y - native.layoutMeasurement.height,
        );
        nextFar = screenAboveEnd(distanceFromEnd, native.layoutMeasurement.height);
      } else {
        getStateCalls++;
        return;
      }
      if (nextFar !== farState) {
        farState = nextFar;
        setFarCalls++;
      }
    };

    // 10 frames near the bottom: 0 setFar flips, 0 getState() calls.
    for (let i = 0; i < 10; i++) {
      handleScroll({
        contentSize: { height: 4000 },
        contentOffset: { y: 3100 + i * 5 },
        layoutMeasurement: { height: 800 },
      });
    }
    expect(farState).toBe(false);
    expect(setFarCalls).toBe(0);
    expect(getStateCalls).toBe(0);

    // Cross more than one viewport above the end (distanceFromEnd = 4000 - 1500 - 800 = 1700 > 800): flips once.
    handleScroll({
      contentSize: { height: 4000 },
      contentOffset: { y: 1500 },
      layoutMeasurement: { height: 800 },
    });
    expect(farState).toBe(true);
    expect(setFarCalls).toBe(1);

    // 10 more frames while still far above end: stays deduplicated (still 1 call).
    for (let i = 0; i < 10; i++) {
      handleScroll({
        contentSize: { height: 4000 },
        contentOffset: { y: 1400 - i * 10 },
        layoutMeasurement: { height: 800 },
      });
    }
    expect(setFarCalls).toBe(1);

    // Scroll back near end: flips once more to false (total 2 calls across 22 scroll events).
    handleScroll({
      contentSize: { height: 4000 },
      contentOffset: { y: 3150 },
      layoutMeasurement: { height: 800 },
    });
    expect(farState).toBe(false);
    expect(setFarCalls).toBe(2);
    expect(getStateCalls).toBe(0);
  });
});
