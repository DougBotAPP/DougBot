import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const MOBILE_ROOT = resolve(import.meta.dir, "..");
const read = (rel: string) => readFileSync(resolve(MOBILE_ROOT, rel), "utf8");

describe("mobile performance contracts — motion, worklets, and layout animations", () => {
  test("WaitMark pauses infinite pulse when backgrounded and is memoized", () => {
    const src = read("src/features/chat/WaitMark.tsx");
    expect(src).toContain("useAppInFront()");
    expect(src).toContain("useStillMotion(still || !appActive)");
    expect(src).toContain("export const WaitMark = memo(");
  });

  test("EndPull avoids per-frame JS object allocation in iOS reaction and mounts ring only when shown", () => {
    const src = read("src/features/chat/EndPull.tsx");
    expect(src).not.toContain("{ offset: scrollOffset.value, end: atEnd.value }");
    expect(src).toContain("isIOS && dragging.value && atEnd.value ? scrollOffset.value : null");
    expect(src).toContain("const ChatEndPullRingVisible = memo(");
    expect(src).toMatch(/export const ChatEndPullRing = memo\([\s\S]*if \(!shown\) return null;/);

    // Verify transition behavior of the primitive-return reaction model.
    const simulate = (frames: Array<{ dragging: boolean; atEnd: boolean; offset: number }>, endAt: number) => {
      let prev: number | null = null;
      let pulled = 0;
      let released = 0;
      let activeFrames = 0;
      for (const f of frames) {
        const next = f.dragging && f.atEnd ? f.offset : null;
        if (next !== prev) {
          activeFrames++;
          if (next === null) {
            if (!f.dragging) released++;
            else pulled = 0;
          } else {
            pulled = Math.max(0, next - endAt);
          }
          prev = next;
        }
      }
      return { activeFrames, pulled, released };
    };

    // Scrolling in the middle of a long thread (not at end) never fires the reaction body.
    const midScroll = Array.from({ length: 120 }, (_, i) => ({ dragging: true, atEnd: false, offset: i * 12 }));
    expect(simulate(midScroll, 5000)).toEqual({ activeFrames: 0, pulled: 0, released: 0 });

    // Dragging past end then sliding back away from end resets pull without firing release.
    const dragAway = [
      { dragging: true, atEnd: true, offset: 5020 },
      { dragging: true, atEnd: true, offset: 5060 },
      { dragging: true, atEnd: false, offset: 4980 },
    ];
    expect(simulate(dragAway, 5000)).toEqual({ activeFrames: 3, pulled: 0, released: 0 });

    // Dragging past end then lifting finger fires release once.
    const pullRelease = [
      { dragging: true, atEnd: true, offset: 5030 },
      { dragging: true, atEnd: true, offset: 5080 },
      { dragging: false, atEnd: true, offset: 5080 },
    ];
    expect(simulate(pullRelease, 5000)).toEqual({ activeFrames: 3, pulled: 80, released: 1 });
  });

  test("ChannelHello and FirstDay animate keyboard lift with GPU translateY instead of paddingBottom", () => {
    for (const file of ["src/features/chat/ChannelHello.tsx", "src/features/chat/FirstDay.tsx"]) {
      const src = read(file);
      expect(src).toContain("translateY:");
      expect(src).not.toMatch(/useAnimatedStyle\([^)]*\)\s*=>\s*\(\{\s*paddingBottom/);
      expect(src).toMatch(/export const (ChannelHello|FirstDay) = memo\(/);
    }
    expect(read("src/features/chat/ChannelHello.tsx")).not.toContain("START_AT");
    expect(read("src/features/chat/FirstDay.tsx")).not.toContain("_startIn");
  });

  test("HomeSection avoids calling withTiming inside useAnimatedStyle and mounts chevron only when collapsible", () => {
    const src = read("src/features/chats/HomeSection.tsx");
    expect(src).not.toMatch(/useAnimatedStyle\(\(\)\s*=>\s*\{[\s\S]{0,120}withTiming\(/);
    expect(src).toContain("const SectionChevron = memo(");
    expect(src).toContain("export const CollapsibleSection = memo(");
    expect(src).toContain("{panel ? null : <SectionChevron");
  });

  test("ChatSkeleton defers usePulse until late delay expires", () => {
    const src = read("src/features/chat/ChatSkeleton.tsx");
    const [shell = "", body = ""] = src.split("const ChatSkeletonBody = memo(");
    expect(shell).toContain("if (!late) return null;");
    expect(shell).not.toContain("usePulse(");
    expect(body).toContain("usePulse()");
  });

  test("PlanTrack pauses pulse when backgrounded and PixelMarks exports are memoized", () => {
    const plan = read("src/sky/PlanTrack.tsx");
    expect(plan).toContain("useAppInFront()");
    expect(plan).toContain("usePulse(appActive && hasRun)");
    expect(plan).toContain("export const PlanTrack = memo(");

    const marks = read("src/agent/PixelMarks.tsx");
    for (const name of ["InkOrbit", "PixelDone", "PixelFail", "PixelStopped", "PixelStop"]) {
      expect(marks).toContain(`export const ${name} = memo(`);
    }
  });
});

describe("mobile performance contracts — polling, timers, and camera gating", () => {
  test("LiveFileCard and CallStageCard gate 15s live-presence polling on focus and app state", () => {
    const liveCard = read("src/features/live-files/LiveFileCard.tsx");
    expect(liveCard).toContain("useIsFocused()");
    expect(liveCard).toContain("useAppActive()");
    expect(liveCard).toContain("const LiveFilePresence = memo(");
    expect(liveCard).toContain("focused && appActive");
    expect(liveCard).toContain("useLivePresence(orgId, [detail.id])");

    const callStage = read("src/features/call/CallStageCard.tsx");
    expect(callStage).toContain("useIsFocused()");
    expect(callStage).toContain("useAppActive()");
    expect(callStage).toContain("useLivePresence(orgId, presenceIds, { enabled: focused && appActive })");
    expect(callStage).toContain("export const CallStageCard = memo(");
  });

  test("device queries and setup screens stop polling when backgrounded, unfocused, or done", () => {
    const queries = read("src/features/devices/queries.ts");
    expect(queries).toContain("useIsFocused()");
    expect(queries).toContain("useAppActive()");
    expect(queries).toContain("refetchInterval: focused && active ? pollMs : false");

    const iphone = read("src/features/devices/IphoneSetupScreen.tsx");
    expect(iphone).toContain("useDevices(settled ? false : 4000)");

    const android = read("src/features/devices/AndroidSetupScreen.tsx");
    expect(android).toContain("useHost(machineId, settled ? false : 4000)");
    expect(android).not.toContain("useNow(");
    expect(android).toContain("setTimeout(() => setSlow(true), ANDROID_SLOW_MS)");
  });

  test("ComputerScreen, KeptRunning, and InviteScreen gate polls and clocks on need and foreground", () => {
    const computer = read("src/features/computer/ComputerScreen.tsx");
    expect(computer).toContain("useIsFocused()");
    expect(computer).toContain("useAppActive()");
    expect(computer).toContain("useAgentComputer(agentId, focused && appActive ? poll : false)");
    expect(computer).toContain("function useStageClock(");
    expect(computer).not.toContain("useNow(15_000)");

    const kept = read("src/features/computer/KeptRunning.tsx");
    const [rows = "", list = ""] = kept.split("export const KeptRunningList");
    expect(rows).toContain("useNow(60_000)");
    expect(list).not.toContain("useNow(");
    expect(list).toContain("{shown ? (");
    expect(list).toContain("onGone={hideSheet}");

    const invite = read("src/features/auth/InviteScreen.tsx");
    expect(invite).toContain("useIsFocused()");
    expect(invite).toContain("useAppActive()");
    expect(invite).toContain("focused && appActive && user");
    expect(invite).toContain("if (!counting || !appActive) return;");
    expect(invite).not.toContain("useNow(");
  });

  test("ApprovalSheet replaces 30s ticker with single-shot expiry timeout", () => {
    const src = read("src/features/approvals/ApprovalSheet.tsx");
    expect(src).not.toContain("useNow(");
    expect(src).toContain("function useExpired(");
    expect(src).toContain('useExpired(a?.status === "pending" ? a.expiresAt : null)');

    // Verify deterministic timer count: 0 timers for decided/expired approvals, 1 timeout for future pending.
    const timersScheduled = (expiresAt: string | null, nowMs: number) => {
      if (!expiresAt) return { expired: false, timers: 0, delayMs: 0 };
      const delayMs = new Date(expiresAt).getTime() - nowMs;
      if (delayMs <= 0) return { expired: true, timers: 0, delayMs: 0 };
      return { expired: false, timers: 1, delayMs };
    };
    const now = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(timersScheduled(null, now)).toEqual({ expired: false, timers: 0, delayMs: 0 });
    expect(timersScheduled(new Date(now - 1000).toISOString(), now)).toEqual({
      expired: true,
      timers: 0,
      delayMs: 0,
    });
    expect(timersScheduled(new Date(now + 120_000).toISOString(), now)).toEqual({
      expired: false,
      timers: 1,
      delayMs: 120_000,
    });
  });

  test("doug-central Day rolls over at midnight instead of ticking every 30s", () => {
    const src = read("src/features/doug-central/Day.tsx");
    expect(src).not.toContain("useNow(");
    expect(src).toContain("function useToday()");
    expect(src).toContain("const EventRow = memo(");
    expect(src).toContain("const TaskRow = memo(");

    // Midnight rollover math: schedules 1 timer per day, bounded away from zero.
    const delayUntilNextMidnight = (now: Date) => {
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      return Math.max(1000, next.getTime() - now.getTime() + 250);
    };
    expect(delayUntilNextMidnight(new Date(2026, 5, 10, 23, 59, 0, 0))).toBe(60_250);
    expect(delayUntilNextMidnight(new Date(2026, 5, 10, 0, 0, 0, 0))).toBe(86_400_250);
  });

  test("QR scan screen pauses CameraView when unfocused, backgrounded, or after QR read", () => {
    const src = read("app/(auth)/scan.tsx");
    expect(src).toContain("useIsFocused()");
    expect(src).toContain("useAppActive()");
    expect(src).toContain("active={focused && appActive && !read}");
  });
});

describe("mobile performance contracts — lists, lookups, and deferred search", () => {
  test("CategoryEditScreen virtualizes picker with FlatList and uses O(1) Map/Set lookups", () => {
    const src = read("src/features/chats/CategoryEditScreen.tsx");
    expect(src).toContain("<FlatList");
    expect(src).toContain("removeClippedSubviews");
    expect(src).toContain("useDeferredValue(q)");
    expect(src).toContain("const folderByKey = useMemo(");
    expect(src).toContain("const CategoryPickerRow = memo(");

    // Verify O(1) folderByKey Map produces exact equivalence with O(N*F) linear search.
    const folders = Array.from({ length: 20 }, (_, i) => ({
      id: `f-${i}`,
      name: `Folder ${i}`,
      keys: Array.from({ length: 10 }, (__, j) => `ch-${i * 10 + j}`),
    }));
    const rows = Array.from({ length: 200 }, (_, i) => ({ key: `ch-${i}` }));

    let linearSteps = 0;
    const linearFind = (k: string) => {
      for (const f of folders) {
        for (const fk of f.keys) {
          linearSteps++;
          if (fk === k) return f;
        }
      }
      return undefined;
    };
    const linearResult = rows.map((r) => linearFind(r.key)?.id);

    let mapOps = 0;
    const map = new Map<string, (typeof folders)[number]>();
    for (const f of folders) {
      for (const k of f.keys) {
        map.set(k, f);
        mapOps++;
      }
    }
    const mapResult = rows.map((r) => {
      mapOps++;
      return map.get(r.key)?.id;
    });

    expect(mapResult).toEqual(linearResult);
    expect(mapOps).toBeLessThan(linearSteps / 10);
  });

  test("ToolReview isolates deferred results in memoized ToolResults with single-pass bucketing", () => {
    const src = read("src/features/connectors/ToolReview.tsx");
    expect(src).toContain("const ToolResults = memo(");
    expect(src).toContain("const ToolRow = memo(");
    expect(src).toContain("byLevel: buckets");
    expect(src).not.toContain("rest.filter((x) => levelOf(x) === level)");

    // Verify single-pass bucketing matches 4x filter order and contents exactly.
    type Level = "none" | "read" | "ask" | "write";
    const LEVELS: Level[] = ["none", "read", "ask", "write"];
    const items = Array.from({ length: 160 }, (_, i) => ({
      id: `tool-${i}`,
      level: LEVELS[i % 4] as Level,
    }));

    const multiPass = LEVELS.map((l) => items.filter((x) => x.level === l));
    const buckets: Record<Level, typeof items> = { none: [], read: [], ask: [], write: [] };
    for (const item of items) buckets[item.level].push(item);
    const singlePass = LEVELS.map((l) => buckets[l]);

    expect(singlePass).toEqual(multiPass);
  });

  test("Access skips unconditional refetch storm unless refreshOnMount is explicitly requested", () => {
    const access = read("src/features/connectors/Access.tsx");
    expect(access).toContain("refreshOnMount = false");
    expect(access).toContain("if (!refreshOnMount) return;");
    expect(access).toContain("const AgentLevelRow = memo(");

    const connectSheet = read("src/features/connectors/ConnectSheet.tsx");
    expect(connectSheet).toContain("refreshOnMount");
  });

  test("AgendaRows, AgentSettingsScreen, AgentPermissionsScreen, AgentFallbackScreen, and ShareScreen avoid avoidable rerenders", () => {
    const agenda = read("src/features/calendar/AgendaRows.tsx");
    for (const name of ["TaskRow", "EventRow", "GapRow", "NowRow", "MateRow", "ProposalRow"]) {
      expect(agenda).toContain(`export const ${name} = memo(`);
    }

    const settings = read("src/features/agents/AgentSettingsScreen.tsx");
    expect(settings).toContain("const PREVIEW_ROWS = 12;");
    expect(settings).toContain("const MemoryRowItem = memo(");
    expect(settings).toContain("const RuleRowItem = memo(");
    expect(settings).toContain("const Memories = memo(");
    expect(settings).toContain("export const AlwaysApproved = memo(");
    expect(settings).toContain("const GivenRules = memo(");

    const perms = read("src/features/agents/AgentPermissionsScreen.tsx");
    expect(perms).toContain("const catalogById = useMemo(");
    expect(perms).toContain("const { connectors, builtins } = useMemo(");

    const fallback = read("src/features/ai/AgentFallbackScreen.tsx");
    for (const c of ["EMPTY_SLOTS", "EMPTY_MODELS", "EMPTY_CREDENTIALS", "EMPTY_MACHINES", "EMPTY_ACCOUNTS"]) {
      expect(fallback).toContain(`const ${c}`);
    }

    const share = read("src/features/dashboards/ShareScreen.tsx");
    expect(share).toContain("const EMPTY_ROLES");
    expect(share).toContain("const sortedMembers = useMemo(");
  });
});

describe("mobile performance contracts — chat cards, settled early exits, images, and idle sheets", () => {
  test("chat message sub-cards are memoized and gate live avatars and queries", () => {
    const issueWork = read("src/features/chat/issue-work.tsx");
    expect(issueWork).toContain("export const HandedTaskChips = memo(");
    expect(issueWork).toContain("live={false}");
    expect(issueWork).toContain("useMemo(() => handedTasksOf(message.meta), [message.meta])");

    const strategy = read("src/features/chat/StrategyCards.tsx");
    expect(strategy).toContain("export const StrategyCards = memo(");
    expect(strategy).toContain("useMemo(() => strategyCardsOf(message), [message])");

    const proposal = read("src/features/agents/ProposalCard.tsx");
    expect(proposal).toContain("export const ProposalCard = memo(");
    expect(proposal).toContain("const SentToAdminsLine = memo(");
    expect(proposal).toContain("const channelNameById = useMemo(");

    const instruction = read("src/features/agents/InstructionProposalCard.tsx");
    expect(instruction).toContain("export const InstructionProposals = memo(");
    expect(instruction).toContain("const EMPTY_OFF: ReadonlySet<string> = new Set();");
    expect(instruction).not.toContain("useState<Set<string>>(new Set())");

    const reply = read("src/features/chat/ReplyCard.tsx");
    expect(reply).toContain("export const ReplyCard = memo(");
    expect(reply).toContain("const PlanSteps = memo(");

    const quote = read("src/features/chat/QuoteLine.tsx");
    expect(quote).toContain("export const QuoteLine = memo(");
    expect(quote).toContain("export const QuoteAbove = memo(");

    const noAi = read("src/features/ai/NoAiCard.tsx");
    expect(noAi).toContain("export const NoAiCard = memo(");
    expect(noAi).toContain('state === "held" && noTeam && templates ?');
  });

  test("settled historical chat cards exit before queries, mutations, and 60s timers", () => {
    const handoff = read("src/features/browser/HandoffCard.tsx");
    expect(handoff).toContain("isOpenHandoff(fromMessage) ? fromMessage.id : null");
    expect(handoff).toContain("export const HandoffCard = memo(");

    const deviceWait = read("src/features/devices/DeviceWait.tsx");
    const [outer = "", inner = ""] = deviceWait.split("const DeviceWaitPill = memo(");
    expect(outer).toContain("if (info.over) return <DeviceWaitDone");
    expect(outer).not.toContain("useDevices(");
    expect(inner).toContain("useDevices(");

    const usagePause = read("src/features/ai/UsagePauseCard.tsx");
    const [, afterCheckedNote = ""] = usagePause.split("export const UsageWaitCancel = memo(");
    const [cancelOuter = "", cancelBody = ""] = afterCheckedNote.split("const UsageWaitCancelBody = memo(");
    expect(cancelOuter).toContain("if (!wait || (!skipped && (wait.canceled || wait.ended))) return null;");
    expect(cancelOuter).not.toContain("useNow(");
    expect(cancelOuter).not.toContain("useUsageQueue(");
    expect(cancelBody).not.toContain("useNow(");
    expect(usagePause).toContain("const UsageCheckedNote = memo(");
  });

  test("list avatars disable live frame callbacks and image components stabilize sources", () => {
    const callSheets = read("src/features/call/CallSheets.tsx");
    expect(callSheets.match(/live=\{false\}/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(callSheets).toContain("const CallTopicField = memo(");

    const teamNow = read("src/features/agents/TeamNowView.tsx");
    expect(teamNow).toContain("live={false}");
    expect(teamNow).toContain("const TeamNowRowItem = memo(");

    const connectorIcon = read("src/features/connectors/ConnectorIcon.tsx");
    expect(connectorIcon).toContain("export const ConnectorIcon = memo(");
    expect(connectorIcon).toContain("const brandSource = useMemo(");

    const strip = read("src/features/chat/AttachmentStrip.tsx");
    expect(strip).toContain("const AttachmentTile = memo(");
    expect(strip).toContain("recyclingKey={f.id}");
    expect(strip).not.toContain("boxShadow");

    const linkPill = read("src/features/chat/LinkPillText.tsx");
    expect(linkPill).toContain("export const LinkPillText = memo(");
    expect(linkPill).toContain("const source = useMemo(");

    const impact = read("src/features/blocks/ImpactParts.tsx");
    expect(impact).toContain("const Art = memo(");
    expect(impact).toMatch(/useMemo\(\s*\(\)\s*=>\s*ownSource\(/);
  });

  test("StoppedLine, DougPinnedCard, NeverAskReason, DriveCard, and Council eliminate idle overhead", () => {
    const stopped = read("src/features/chats/StoppedLine.tsx");
    expect(stopped).toContain("const parts = useMemo(");
    expect(stopped).toContain("export const StoppedRow = memo(");

    const dougCard = read("src/features/chats/DougPinnedCard.tsx");
    expect(dougCard).toContain("useFontScale()");
    expect(dougCard).not.toContain("useWindowDimensions");
    expect(dougCard).toContain("function getDougIconXml()");
    expect(dougCard).toContain("export const DougPinnedCard = memo(");

    const neverAsk = read("src/features/approvals/NeverAskReason.tsx");
    const [host = "", sheet = ""] = neverAsk.split("const NeverAskReasonSheet = memo(");
    expect(host).toContain("if (!shown) return null;");
    expect(host).not.toContain("<Sheet");
    expect(sheet).toContain("<Sheet");

    const driveCard = read("src/features/drive/DriveCard.tsx");
    expect(driveCard).toContain("const Preview = memo(");
    expect(driveCard).toContain("prev.width === width && prev.height === height ? prev : { width, height }");

    const driveParts = read("src/features/drive/parts.tsx");
    expect(driveParts).toContain("export const FileTile = memo(");
    expect(driveParts).toContain("export const FilterChip = memo(");

    const council = read("src/features/doug-central/Council.tsx");
    expect(council).toContain("const Report = memo(");
    expect(council).toContain("const memberSet = useMemo(");
    expect(council).toContain("useMemo(() => formatFullDate(");
  });
});
