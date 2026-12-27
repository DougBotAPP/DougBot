import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sameCallActivityState } from "../src/features/call/logic";
import { firstLines, summarizeDiffFiles } from "../src/features/files/logic";
import { isLiveActivityEvent } from "../src/features/live-activity/logic";

const mobileRoot = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(mobileRoot, rel), "utf8");

describe("chat row hot-path performance invariants", () => {
  test("firstLines matches split/slice/join exactly without scanning past maxLines", () => {
    expect(firstLines("", 10)).toBe("");
    expect(firstLines("one line", 0)).toBe("");
    expect(firstLines("one line", 10)).toBe("one line");
    expect(firstLines("a\nb\nc", 3)).toBe("a\nb\nc");
    expect(firstLines("a\nb\nc\nd", 3)).toBe("a\nb\nc");
    expect(firstLines("a\r\nb\r\nc\r\nd", 2)).toBe("a\r\nb\r");
    expect(firstLines("\n\n\n", 2)).toBe("\n");

    const lines = Array.from({ length: 50_000 }, (_, i) => `log-line-${i}: payload=ok`);
    const huge = lines.join("\n");
    expect(firstLines(huge, 10)).toBe(lines.slice(0, 10).join("\n"));
  });

  test("summarizeDiffFiles computes totals and capped cover entries in a single pass", () => {
    expect(summarizeDiffFiles([])).toEqual({ total: { added: 0, removed: 0 }, coverFiles: [] });

    const files = Array.from({ length: 10 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      patch: `@@ -1,2 +1,3 @@\n+const a${i} = 1;\n+const b${i} = 2;\n-const old${i} = 0;\n`,
    }));
    const summary = summarizeDiffFiles(files, 3);
    expect(summary.total).toEqual({ added: 20, removed: 10 });
    expect(summary.coverFiles).toEqual([
      { path: "src/file-0.ts", added: 2, removed: 1 },
      { path: "src/file-1.ts", added: 2, removed: 1 },
      { path: "src/file-2.ts", added: 2, removed: 1 },
    ]);
  });

  test("SwipeReply uses zero-hook outer shell, memoized gesture config, and lazy reply indicator", () => {
    const src = read("src/features/chat/SwipeReply.tsx");
    expect(src).toContain("export const SwipeReply = memo(");
    const outer = src.slice(src.indexOf("export const SwipeReply = memo("), src.indexOf("const styles ="));
    expect(outer).toContain("if (!enabled) return <>{children}</>;");
    expect(outer).not.toContain("useSharedValue(");
    expect(outer).not.toContain("usePanGesture(");
    expect(src).toContain("const panConfig = useMemo<PanGestureConfig>(");
    expect(src).toContain("useAnimatedReaction(");
    expect(src).toContain("const SwipeReplyMark = memo(");
  });

  test("ClippedMessage is memoized, skips onLayout & Animated.View when already open, and flattens gradients", () => {
    const src = read("src/features/chat/ClippedMessage.tsx");
    expect(src).toContain("export const ClippedMessage = memo(");
    expect(src).toContain("export function compositeBehind(");
    expect(src).toContain("if (open && !tapped) return <View>{body}</View>;");
    expect(src).toMatch(/onLayout=\{\s*open\s*\?\s*undefined\s*:/);
  });

  test("MessageMenu skips hooks off iOS and keys onContent sync on a stable group signature", () => {
    const src = read("src/features/chat/MessageMenu.tsx");
    expect(src).toContain("export const MessageMenuFor = memo(");
    const outer = src.slice(src.indexOf("export const MessageMenuFor = memo("));
    expect(outer).toContain('if (Platform.OS !== "ios") return <>{props.children}</>;');
    expect(outer).not.toContain("useState(");
    expect(outer).not.toContain("useContext(");
    expect(src).toContain("export function menuGroupsSignature(");
    expect(src).toContain("}, [sig, onContent, stableReact]);");
  });

  test("Receipts, Returns, ChatMedia, MentionPicker, AttachmentTile, ImageStack, ZoomableImage, and TrailCard stay memoized and lean", () => {
    const receipts = read("src/features/chat/Receipts.tsx");
    expect(receipts).toContain("export const Receipts = memo(");
    expect(receipts).toContain("const Sentence = memo(");
    expect(receipts).toContain("useMemo(");

    const returns = read("src/features/chat/Returns.tsx");
    expect(returns).toContain("export const ReturnLine = memo(");
    expect(returns).toContain("export function roundLayoutWidth(");
    expect(returns).toContain("about ? (");

    const media = read("src/features/chat/ChatMedia.tsx");
    expect(media).toContain("export const ChatMedia = memo(");
    expect(media).toContain("const ChatGif = memo(");
    expect(media).toContain("useAppInFront");
    expect(media).toContain("useLivePaused");
    expect(media).toContain("!reduced && !paused && appActive");

    const mention = read("src/features/chat/MentionPicker.tsx");
    expect(mention).toContain("export const MentionPicker = memo(");
    expect(mention).toContain("useMemo(");
    expect(mention).toContain("live={false}");

    const tile = read("src/features/files/AttachmentTile.tsx");
    expect(tile).toContain("export const AttachmentTile = memo(");
    expect(tile).toContain("const Cover = memo(");
    expect(tile).toContain("const LinesCover = memo(");
    expect(tile).toContain("firstLines(text, COVER_LINES)");
    expect(tile).toContain("summarizeDiffFiles(");
    const linesCover = tile.slice(tile.indexOf("const LinesCover ="), tile.indexOf("const FilesCover ="));
    expect(linesCover).not.toContain('.split("\\n")');

    const stack = read("src/features/files/ImageStack.tsx");
    expect(stack).toContain("export const ImageStack = memo(");
    expect(stack).toContain("const StackCard = memo(");
    expect(stack).toContain("const Dot = memo(");
    expect(stack).toContain("useMemo<PanGestureConfig>(");
    expect(stack).toContain("useMemo<TapGestureConfig>(");
    expect(stack).toContain("scaleX");
    const dotFn = stack.slice(stack.indexOf("const Dot = memo("), stack.indexOf("const styles ="));
    expect(dotFn).not.toContain("width:");

    const zoom = read("src/features/files/ZoomableImage.tsx");
    expect(zoom).toContain("export const ZoomableImage = memo(");
    expect(zoom).toContain("const source = useMemo(");
    expect(zoom).toContain("useMemo<PinchGestureConfig>(");
    expect(zoom).toContain("useMemo<PanGestureConfig>(");
    expect(zoom).toContain("useMemo<TapGestureConfig>(");

    const trail = read("src/features/browser/TrailCard.tsx");
    expect(trail).toContain("export const TrailCard = memo(");
    expect(trail).toContain("useMemo(");
  });
});

describe("agent visuals performance invariants", () => {
  test("PersonAvatar skips hidden LinearGradient/Text under loaded photos and hoists constants", () => {
    const src = read("src/agent/PersonAvatar.tsx");
    expect(src).toContain("export const PersonAvatar = memo(");
    expect(src).toContain("if (photo && !failed)");
    const photoBranch = src.slice(src.indexOf("if (photo && !failed)"), src.indexOf("return ("));
    expect(photoBranch).not.toContain("<LinearGradient");
    expect(photoBranch).not.toContain("<RNText");
  });

  test("PixelOrbit and StickerCanvas pause infinite animations when backgrounded", () => {
    const orbit = read("src/agent/PixelOrbit.tsx");
    expect(orbit).toContain("export const Spinner = memo(");
    expect(orbit).toContain("export const PixelOrbit = memo(");
    expect(orbit).toContain("useAppInFront");

    const sticker = read("src/agent/StickerCanvas.tsx");
    expect(sticker).toContain("useAppInFront");
    expect(sticker).toContain("stickerSvgCache");
    expect(sticker).toContain("peekBotAvatarUri");
    expect(sticker).toContain("rasterizeBotAvatarUri");
  });
});

describe("home queries, computer watch, live voice, live files, timers, AI setup, and web tabs", () => {
  test("WidgetBodies avoids useAllTools fan-out and skips discarded Mini foot JSX", () => {
    const widgets = read("src/features/home/WidgetBodies.tsx");
    expect(widgets).not.toContain("useAllTools");
    expect(widgets).toContain("useContext(Mini)");
    expect(widgets).toContain("useWhatsAppShown");

    const allSheet = read("src/features/chats/AllSheet.tsx");
    expect(allSheet).toContain("availableKeys.has(");
    expect(allSheet).toContain("whatsappCount: !conversation");

    const homeTools = read("src/features/chats/HomeTools.tsx");
    expect(homeTools).toContain("export const HomeTools = memo(");
    expect(homeTools).toContain("export const ToolTile = memo(");
    expect(homeTools).toContain("useMemo(");
  });

  test("DmComputerButton opens a single useWatchableComputer observer tree and handoffQ respects poll", () => {
    const btn = read("src/features/chat/DmComputerButton.tsx");
    expect(btn).toContain("export const DmComputerButton = memo(");
    expect(btn).toContain("export function useComputerSaysFor(");
    const dmBody = btn.slice(btn.indexOf("export const DmComputerButton = memo("));
    expect(dmBody.match(/useWatchableComputer\(/g)?.length).toBe(1);
    expect(dmBody).toContain("useComputerSaysFor(view)");

    const computer = read("src/features/computer/useAgentComputer.ts");
    expect(computer).toContain("refetchInterval: poll ? HANDOFF_POLL_MS : false");
  });

  test("ScreenWatch unmounts parked WebView on background or idle timeout and ScreenPage memoizes WebView props", () => {
    const watch = read("src/features/computer/ScreenWatch.tsx");
    expect(watch).toContain("export const PARKED_UNMOUNT_MS = 15_000;");
    expect(watch).toContain("useAppInFront");
    expect(watch).toContain("export const ScreenWatch = memo(");
    expect(watch).toContain("{unmounted ? null : (");
    expect(watch).toContain("{parked || unmounted ? null : (");

    const page = read("src/features/computer/ScreenPage.tsx");
    expect(page).toContain("export const ScreenPage = memo(");
    expect(page).toContain("const source = useMemo(");
    expect(page).toContain("const originWhitelist = useMemo(");
    expect(page).toContain("const injectedBeforeLoad = useMemo(");

    const pointer = read("src/features/computer/AgentPointer.tsx");
    expect(pointer).toContain("export const DesktopAgentPointer = memo(");
  });

  test("sameCallActivityState compares primitive fields accurately without JSON.stringify", () => {
    const base = { line: "Ouvindo", phase: "listening", muted: false };
    expect(sameCallActivityState(null, base)).toBe(false);
    expect(sameCallActivityState(base, { ...base })).toBe(true);
    expect(sameCallActivityState(base, { ...base, muted: true })).toBe(false);
    expect(sameCallActivityState(base, { ...base, phase: "talking" })).toBe(false);
    expect(sameCallActivityState(base, { ...base, line: "Falando" })).toBe(false);

    const activity = read("src/features/call/useCallActivity.ts");
    expect(activity).toContain("sameCallActivityState(said, now)");
    expect(activity).not.toContain("JSON.stringify");
  });

  test("live voice calls pause WebRTC stats polling in background, serialize reads, release torn mic, and isolate useTick", () => {
    const agentCall = read("src/features/call/phone-agent-call.ts");
    expect(agentCall).toContain("private readingLevel = false;");
    expect(agentCall).toContain("private foreground = true;");
    expect(agentCall).toContain("if (!pc || this.done || !this.foreground || this.readingLevel) return;");
    expect(agentCall).toContain("this.stopAppWatch?.();");

    const room = read("src/features/call/phone-room.ts");
    expect(room).toContain("private readingLevels = false;");
    expect(room).toContain("private foreground = true;");
    expect(room).toContain("if (this.torn || this.readingLevels || (!this.foreground && !this.hosting)) return;");
    const startMethod = room.slice(room.indexOf("async start("), room.indexOf("setRoute("));
    expect(startMethod).toContain("if (this.torn) {");
    expect(startMethod).toContain("mic.release?.();");

    const callScreen = read("src/features/call/CallScreen.tsx");
    expect(callScreen).toContain("function ElapsedText(");
    expect(callScreen).toContain("<ElapsedText startedAt={s.startedAt} />");
    const agentView = callScreen.slice(
      callScreen.indexOf("function AgentView("),
      callScreen.indexOf("function CallView("),
    );
    expect(agentView).not.toContain("useTick(");
  });

  test("LivePointer collapses PixelArrow to 2 Path views with zero Rect elements", () => {
    const src = read("src/features/live-files/shared/LivePointer.tsx");
    const arrow = src.slice(src.indexOf("const PixelArrow = memo("), src.indexOf("const styles ="));
    expect(arrow.match(/<Path\b/g)?.length).toBe(2);
    expect(arrow).not.toContain("<Rect");
    expect(src).not.toContain("AGENT_ARROW = [");
  });

  test("CanvasScreen isolates useLivePeers into FollowPeerSync, slims CanvasBones, and CropOverlay stays GPU-only", () => {
    const canvas = read("src/features/live-files/canvas/CanvasScreen.tsx");
    expect(canvas).toContain("const FollowPeerSync = memo(");
    expect(canvas).toContain("<FollowPeerSync");
    const mainScreen = canvas.slice(canvas.indexOf("function LiveCanvas("), canvas.indexOf("function CanvasBones("));
    expect(mainScreen).not.toContain("useLivePeers(");
    expect(canvas).not.toContain("Array.from({ length: 12 }");

    const crop = read("src/features/live-files/canvas/CropOverlay.tsx");
    expect(crop).toContain("export const CropOverlay = memo(");
    expect(crop).toContain("const MoveFrame = memo(");
    expect(crop).toContain("const Corner = memo(");
    expect(crop).toContain('transformOrigin: "left top"');
    expect(crop).toContain("useMemo<PanGestureConfig>(");
  });

  test("SlideView fast-paths rect shapes to native View and memoizes Part and shape/text/table renderers", () => {
    const slides = read("src/features/live-files/slides/SlideView.tsx");
    expect(slides).toContain("export function isNativeRectShape(");
    expect(slides).toContain("if (isNativeRectShape(el))");
    expect(slides).toContain("const Part = memo(");
    expect(slides).toContain("const ShapeBody = memo(");
    expect(slides).toContain("const TextBody = memo(");
    expect(slides).toContain("const LineBody = memo(");
    expect(slides).toContain("const ImageBody = memo(");
    expect(slides).toContain("const ChartBody = memo(");
    expect(slides).toContain("const TableBody = memo(");
  });

  test("isLiveActivityEvent passes run/question/approval events and filters noisy high-frequency events", () => {
    const allowed = [
      "run.started",
      "run.updated",
      "run.completed",
      "run.failed",
      "run.cancelled",
      "question.created",
      "question.answered",
      "question.dismissed",
      "approval.created",
      "approval.resolved",
      "agent.run",
      "agent.run.started",
      "agent.step",
      "agent.status",
      "agent.browser.waiting",
      "browser.handoff.updated",
      "device_wait.updated",
      "action_card.updated",
      "notification.created",
      "secret.requested",
      "mission.updated",
    ];
    for (const type of allowed) {
      expect(isLiveActivityEvent(type)).toBe(true);
    }

    const ignored = [
      "",
      "desktop.pointer",
      "agent.typing",
      "presence",
      "presence.updated",
      "live.cursor",
      "live.peers",
      "live.screen",
      "live.stage",
      "whatsapp.message",
      "whatsapp.status",
      "channel.read",
      "message.created",
      "message.delta",
      "message.reaction",
    ];
    for (const type of ignored) {
      expect(isLiveActivityEvent(type)).toBe(false);
    }

    const liveActivity = read("src/features/live-activity/index.ts");
    expect(liveActivity).toContain("if (isLiveActivityEvent(event.type)) liveActivitiesChanged();");
  });

  test("background timers, IssueScreen WorkCard, ConnectAiSteps, and web tabs follow gating and dedup rules", () => {
    const quick = read("src/features/activity/QuickDecisions.tsx");
    expect(quick).toContain("function NowTick(");
    const body = quick.slice(quick.indexOf("export function QuickDecisions("), quick.indexOf("function NowTick("));
    expect(body).not.toContain("useNow(");

    const issue = read("src/features/issues/IssueScreen.tsx");
    const workCard = issue.slice(issue.indexOf("function WorkCard("), issue.indexOf("function ActiveWorkCard("));
    expect(workCard).toContain("if (!w || !isOpen(i)) return null;");
    expect(workCard).not.toContain("useNow(");
    expect(workCard).not.toContain("useAiStatus(");

    const serverErr = read("src/features/chats/HomeServerError.tsx");
    expect(serverErr).toContain("useAppInFront");
    expect(serverErr).toContain("const canRetry = appActive && !offline;");
    expect(serverErr).toContain("if (!canRetry) return;");

    const auth = read("src/features/auth/AuthFlow.tsx");
    expect(auth).toContain("useAppInFront");
    expect(auth).toContain("useNetworkState");
    expect(auth).toContain('const canRetryOffline = offline && step === "email" && appActive && !netOffline;');

    const aiSteps = read("src/features/ai/ConnectAiSteps.tsx");
    expect(aiSteps).toContain("useIsFocused");
    expect(aiSteps).toContain("const pollMs = polls && focused ? PLAN_POLL_MS : false;");
    const flowBody = aiSteps.slice(
      aiSteps.indexOf("export function ConnectAiFlow("),
      aiSteps.indexOf("function PlanPage("),
    );
    expect(flowBody.match(/useAiAccounts\(/g)?.length).toBe(1);
    expect(flowBody.match(/useMachines\(/g)?.length).toBe(1);
    expect(flowBody.match(/useComputerSetup\(/g)?.length).toBe(1);

    const webTabs = read("app/(app)/(tabs)/_layout.web.tsx");
    expect(webTabs).toContain("lazy: true");
    expect(webTabs).toContain("freezeOnBlur: true");
  });
});
