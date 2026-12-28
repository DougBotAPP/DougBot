import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OrgRole, PlanCard, PortalPlan } from "@dougbot/client";
import { peopleWith } from "@dougbot/client/lib/roles";
import { createFrameClock } from "../src/agent/clock";
import {
  composerRequestFor,
  currentComposerRequest,
  requestComposerText,
  takeComposerRequest,
} from "../src/features/chat/composer-request";
import { agentPickNow, chooseAgent, closeAgentPick, openAgentPick } from "../src/features/dashboards/agent-pick";
import { followingIn, setFollowing } from "../src/features/live-files/shared/follow";
import { editorText, LINE_BREAK, paragraphTexts } from "../src/features/live-files/slides/logic";
import { cardOfItem } from "../src/features/portal/model";
import { clearShare, receiveShare, type Shared } from "../src/features/share/inbox";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");

describe("background-leaking withRepeat GPU loops pause when app is not active", () => {
  test("still.ts checks useAppInFront() inside useStillMotion(extra = false)", () => {
    const code = src("ui/motion/still.ts");
    expect(code).toContain('import { useAppInFront } from "./light"');
    expect(code).toContain("export function useStillMotion(extra = false): boolean");
    expect(code).toContain("const inFront = useAppInFront();");
    expect(code).toContain("return reduced || paused || !inFront || extra;");
  });

  test("DougFace.tsx gates thinking/sleeping withRepeat loops on inFront", () => {
    const code = src("ui/motion/DougFace.tsx");
    expect(code).toContain("if (!moving || paused || !inFront) return;");
    expect(code).toContain("[moving, paused, inFront, face, autoLookX, breath]");
  });

  test("Dither.tsx usePulse delegates to useStillMotion(!active)", () => {
    const code = src("sky/Dither.tsx");
    expect(code).toContain('import { useStillMotion } from "@/ui/motion/still"');
    expect(code).toContain("const moving = !useStillMotion(!active);");
  });
});

describe("unfocused/settled polling gates and isolated useNow clocks", () => {
  test("DougCentralScreen focuses polling queries and mounts BriefingSheet lazily", () => {
    const code = src("features/doug-central/DougCentralScreen.tsx");
    expect(code).toContain("const focused = useIsFocused();");
    expect(code).toContain("useDougCentral({ enabled: focused })");
    expect(code).toContain("useDougCentralActivity(focused)");
    expect(code).toContain("const [briefingMounted, setBriefingMounted] = useState(false);");
    expect(code).toContain("{briefingMounted ? <BriefingSheet");
  });

  test("StudioProduction stops polling when unfocused or review is approved/archived", () => {
    const code = src("features/review/StudioProduction.tsx");
    expect(code).toContain("if (!focused) return false;");
    expect(code).toContain('status !== "approved" && status !== "archived"');
  });

  test("StorageScreen gates useStorageMigration on useIsFocused()", () => {
    const code = src("features/settings/StorageScreen.tsx");
    expect(code).toContain("const focused = useIsFocused();");
    expect(code).toContain("useStorageMigration(orgId, focused)");
  });

  test("status/hooks.ts only ticks workClock when active and uses WeakMap O(1) indexes", () => {
    const code = src("features/status/hooks.ts");
    expect(code).toContain("const active = Boolean(agentId && work);");
    expect(code).toContain("active ? workClock.subscribe(WORK_TICK_MS, listener) : noop");
    expect(code).toContain("personMapOf(people.data)?.get(meId)");
    expect(code).toContain("channelNames?.get(id)");
    expect(code).not.toContain("channels?.find(");
  });

  test("countdown, settled approval, empty task/usage queue, and done routine screens isolate useNow", () => {
    // RequestDetails splits pending clock into PendingRequestFromList
    const req = src("features/approvals/RequestScreens.tsx");
    expect(req).toContain('a.status === "pending" ?');
    expect(req).toContain("function PendingRequestFromList");

    // Auth / Delete countdowns isolate 1s tick inside leaf and unmount when done (no 60_000 fallback)
    for (const rel of [
      "features/auth/LinkSteps.tsx",
      "features/me/DeleteAccountScreen.tsx",
      "features/settings/DeleteWorkspaceScreen.tsx",
    ]) {
      const code = src(rel);
      expect({ rel, has60sFallback: code.includes("60_000") }).toEqual({ rel, has60sFallback: false });
      expect({ rel, hasIsolatedTick: /function Resend(Code)?Tick/.test(code) }).toEqual({
        rel,
        hasIsolatedTick: true,
      });
    }

    // AgentTasksScreen isolates useNow(10_000) into AgentTaskList and uses Set for stoppable
    const tasks = src("features/task-manager/AgentTasksScreen.tsx");
    expect(tasks).toContain("function AgentTaskList");
    expect(tasks).toContain("new Set(stoppable)");

    // RoutineScreen isolates useNow(60_000), gates useModels, and memoizes AheadItem/RunItem
    const routine = src("features/routines/RoutineScreen.tsx");
    expect(routine).toContain("useModels(r.canManage || Boolean(r.brain.own))");
    expect(routine).toContain("useModels(editable || Boolean(r.brain.own))");
    expect(routine).toContain("const AheadItem = memo(");
    expect(routine).toContain("const RunItem = memo(");
    expect(routine).toContain("function TickingStripCaption");

    // QueueSheet & UsageQueueSheet memoize rows and eliminate hidden-tab duplicate re-renders
    const queue = src("features/queue/QueueSheet.tsx");
    expect(queue).toContain("const SpillHere = memo(");
    expect(queue).toContain("const WorkingRow = memo(");
    expect(queue).toContain("const WaitingRow = memo(");
    expect(queue).toContain("const QueueLineMemo = memo(QueueLine);");
    expect(queue).toContain("channelById.get(");

    const usageQueue = src("features/queue/UsageQueueSheet.tsx");
    expect(usageQueue).toContain("function UsageQueueEmpty");
    expect(usageQueue).toContain("const WaitingRow = memo(");
    expect(usageQueue).toContain("const SkippedRow = memo(");
    expect(usageQueue).toContain("needsMeasure");
  });
});

describe("memoized media sources & expo-image migration in PushAskSheet", () => {
  test("PushAskSheet uses expo-image, lazy svgDoBot, and single useAppIcon()", () => {
    const code = src("features/push/PushAskSheet.tsx");
    expect(code).toContain('import { Image } from "expo-image"');
    expect(code).not.toMatch(/import\s*\{[^}]*\bImage\b[^}]*\}\s*from\s*"react-native"/);
    expect(code).not.toMatch(/^const\s+APP_ICON\s*=\s*svgDoBot\(/m);
    expect(code).toContain("getAppIconSvg");
    expect(code.match(/useAppIcon\(\)/g)?.length).toBe(1);
    expect(code).toContain("transition={0}");
  });

  test("media surfaces memoize ownSource / { uri } and configure recyclingKey/transition", () => {
    expect(src("features/review/StudioStoryboard.tsx")).toContain("const clipSource = useMemo(");
    expect(src("features/review/StudioStoryboard.tsx")).toContain("const frameSource = useMemo(");
    expect(src("features/review/StudioLibrary.tsx")).toContain("export const StudioFilm = memo(");
    expect(src("features/review/StudioLibrary.tsx")).toContain("const imageSource = useMemo(");
    expect(src("features/review/StudioProduction.tsx")).toContain("const coverSource = useMemo(");
    expect(src("features/portal/parts.tsx")).toContain("const FileThumb = memo(");
    expect(src("features/review/NoteDraft.tsx")).toContain("const DraftThumb = memo(");
    expect(src("features/share/ShareScreen.tsx")).toContain("const Preview = memo(");
    expect(src("features/share/ShareScreen.tsx")).toContain("const Thumb = memo(");
    expect(src("features/whatsapp/WhatsAppPhotoScreen.tsx")).toContain("const file = useMemo(");
  });
});

describe("lazy pull-info sync read & stable useSyncExternalStore hooks", () => {
  test("chat/pull-info.ts performs zero import-time synchronous storage reads", () => {
    const code = src("features/chat/pull-info.ts");
    expect(code).not.toMatch(/let\s+on\s*=\s*readValueSync\(/);
    expect(code).toContain("let on: boolean | undefined;");
    expect(code).toContain('const current = () => (on ??= readValueSync(STORED.pullInfo) !== "off");');
  });

  test("external stores hoist subscribe & getSnapshot instead of passing inline closures", () => {
    for (const rel of [
      "features/dashboards/agent-pick.ts",
      "features/dashboards/edit-roles.ts",
      "ui/held-menu.ts",
      "features/share/inbox.ts",
      "features/launch/launched.ts",
    ]) {
      const code = src(rel);
      expect({ rel, inlineStoreClosure: /useSyncExternalStore\(\s*\(/.test(code) }).toEqual({
        rel,
        inlineStoreClosure: false,
      });
      expect({ rel, inlineSnapshot: /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/.test(code) }).toEqual({
        rel,
        inlineSnapshot: false,
      });
    }

    for (const rel of [
      "features/chat/composer-request.ts",
      "features/live-files/shared/follow.ts",
      "features/live-files/talk/store.ts",
      "features/share/handoff.ts",
      "features/wide/useWhere.ts",
    ]) {
      const code = src(rel);
      expect({ rel, usesCallback: code.includes("useCallback(") }).toEqual({ rel, usesCallback: true });
      expect({ rel, inlineSnapshot: /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/.test(code) }).toEqual({
        rel,
        inlineSnapshot: false,
      });
    }
  });

  test("external store pure APIs maintain state semantics", () => {
    const picked: string[] = [];
    openAgentPick({ agentId: null, apply: (id) => picked.push(id) });
    expect(agentPickNow()?.agentId).toBeNull();
    chooseAgent("ag-1");
    expect(picked).toEqual(["ag-1"]);
    expect(agentPickNow()?.agentId).toBe("ag-1");
    closeAgentPick();
    expect(agentPickNow()).toBeNull();

    requestComposerText("ch-1", "@doug hi");
    const req = currentComposerRequest();
    expect(composerRequestFor(req, "ch-1")?.text).toBe("@doug hi");
    expect(composerRequestFor(req, "ch-2")).toBeNull();
    if (req) takeComposerRequest(req.at);
    expect(currentComposerRequest()).toBeNull();

    setFollowing("f-1", 42);
    expect(followingIn("f-1")).toBe(42);
    setFollowing("f-1", null);
    expect(followingIn("f-1")).toBeNull();

    const shared: Shared = { files: [], text: "hello", at: 1 };
    receiveShare(shared);
    clearShare();
  });
});

describe("eager query gates on unauthorized views", () => {
  test("AgentInfoSheet moves 5 detail-only queries behind seesDetails(agent)", () => {
    const code = src("features/agents/AgentInfoSheet.tsx");
    const splitAt = code.indexOf("function AgentDetailsSections(");
    expect(splitAt).toBeGreaterThan(-1);
    const outer = code.slice(0, splitAt);
    for (const hook of ["useModels(", "useAiStatus(", "usePlatformKey(", "useRoutines(", "useMemory("]) {
      expect({ hook, inOuter: outer.includes(hook) }).toEqual({ hook, inOuter: false });
      expect({ hook, inInner: code.slice(splitAt).includes(hook) }).toEqual({ hook, inInner: true });
    }
  });

  test("InvitesScreen gates queries behind allowed check and memoizes LinkRow", () => {
    const code = src("features/members/InvitesScreen.tsx");
    const splitAt = code.indexOf("function AllowedInvites(");
    expect(splitAt).toBeGreaterThan(-1);
    const outer = code.slice(0, splitAt);
    for (const hook of ["useRoles(", "useChannels(", "useDirectory(", "useJoinRequests(", "useInviteLinks("]) {
      expect({ hook, inOuter: outer.includes(hook) }).toEqual({ hook, inOuter: false });
    }
    expect(code).toContain("const LinkRow = memo(");
  });
});

describe("useDeferredValue, React.memo, and O(N) lookup parity", () => {
  test("all 9 search/picker screens defer filtering with useDeferredValue", () => {
    for (const rel of [
      "features/roles/RolesScreen.tsx",
      "features/roles/PermissionsScreen.tsx",
      "features/members/InvitePickers.tsx",
      "features/shared/PickList.tsx",
      "features/new/NewChatPicker.tsx",
      "features/memory/MemoryNotesScreen.tsx",
      "features/review/StudioScreen.tsx",
      "features/shell/ToolsScreen.tsx",
      "features/dashboards/AgentPickScreen.tsx",
    ]) {
      expect({ rel, deferred: src(rel).includes("useDeferredValue(") }).toEqual({ rel, deferred: true });
    }
  });

  test("O(N) role-count Map matches O(R*P) peopleWith(role, people).length identically", () => {
    const roles: OrgRole[] = [
      { id: "r1", name: "Admin", permissions: ["administrator"], position: 1, editable: true } as OrgRole,
      { id: "r2", name: "Sales", permissions: [], position: 2, editable: true } as OrgRole,
      { id: "r3", name: "Empty", permissions: [], position: 3, editable: true } as OrgRole,
    ];
    const people = [
      { userId: "u1", roleIds: ["r1", "r2", "r2"] },
      { userId: "u2", roleIds: ["r2"] },
      { userId: "u3", roleIds: [] },
      { userId: "u4", roleIds: undefined },
    ];
    const counts = new Map<string, number>();
    for (const p of people) {
      const ids = p.roleIds;
      if (!ids?.length) continue;
      for (const id of new Set(ids)) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const role of roles) {
      expect(counts.get(role.id) ?? 0).toBe(peopleWith(role, people).length);
    }
  });

  test("O(N) plan-card Map across lists + unlisted matches cardOfItem(plan, itemId) identically", () => {
    const mkCard = (id: string, item: string | null): PlanCard => ({ id, item }) as unknown as PlanCard;
    const plan = {
      lists: [
        { id: "l1", cards: [mkCard("c1", "i1"), mkCard("c2", "i2"), mkCard("c3", null)] },
        { id: "l2", cards: [mkCard("c4", "i1"), mkCard("c5", "i3")] },
      ],
      unlisted: [mkCard("c6", "i4"), mkCard("c7", "i2")],
    } as unknown as PortalPlan;

    const map = new Map<string, PlanCard>();
    for (const list of plan.lists) {
      for (const c of list.cards) if (c.item && !map.has(c.item)) map.set(c.item, c);
    }
    for (const c of plan.unlisted) if (c.item && !map.has(c.item)) map.set(c.item, c);

    for (const itemId of ["i1", "i2", "i3", "i4", "missing"]) {
      expect(map.get(itemId) ?? null).toBe(cardOfItem(plan, itemId));
    }
  });

  test("O(N) approval Map lookup matches linear Array.find identically", () => {
    const approvals = [
      { id: "a1", status: "pending" },
      { id: "a2", status: "approved" },
      { id: "a3", status: "pending" },
    ];
    const cardIds = ["a3", "missing", "a1", "a3"];
    const byId = new Map(approvals.map((a) => [a.id, a]));
    expect(cardIds.map((id) => byId.get(id))).toEqual(cardIds.map((id) => approvals.find((a) => a.id === id)));
  });

  test("chat cards, lists, and shared primitives are wrapped in React.memo", () => {
    const missions = src("features/missions/cards.tsx");
    for (const name of [
      "MissionCard",
      "MissionCardView",
      "SetupFailedCard",
      "ReviewCard",
      "ReviewCardView",
      "DecisionCard",
      "DecisionCardView",
      "PlanCard",
    ]) {
      expect({ name, memoized: missions.includes(`export const ${name} = memo(`) }).toEqual({ name, memoized: true });
    }
    expect(missions).toContain("const Findings = memo(");
    expect(missions).toContain("function ProposedPlanCard(");

    expect(src("features/ai/OfferApprovals.tsx")).toContain("export const OfferApprovals = memo(");
    expect(src("features/settings/VoiceSettingsScreen.tsx")).toContain("const AgentVoiceRow = memo(");
    expect(src("features/settings/ComputersScreen.tsx")).toContain("const AgentComputerRow = memo(");
    expect(src("features/members/InvitePeople.tsx")).toContain("const LinkMode = memo(");
    expect(src("features/shared/AccessList.tsx")).toContain("export const AccessList = memo(");
    expect(src("ui/DiffView.tsx")).toContain("export const DiffView = memo(");
    expect(src("ui/LogoMark.tsx")).toContain("export const LogoMark = memo(");
    expect(src("ui/SectorMark.tsx")).toContain("export const SectorMark = memo(");
  });
});

describe("slides/logic.ts regex hoist & agent/clock.ts zero-churn fanout", () => {
  test("slides/logic.ts hoists LINE_BREAK_RE and preserves paragraphTexts round-trip parity", () => {
    const code = src("features/live-files/slides/logic.ts");
    expect(code).toContain('const LINE_BREAK_RE = new RegExp(LINE_BREAK, "g");');
    expect(code).not.toContain('new RegExp(LINE_BREAK, "g"), "\\n"');

    expect(paragraphTexts("")).toEqual([""]);
    expect(paragraphTexts(`a${LINE_BREAK}b\nc\r\nd${LINE_BREAK}${LINE_BREAK}e\rf`)).toEqual([
      "a\nb",
      "c",
      "d\n\ne",
      "f",
    ]);
    const doc = [
      { runs: [{ text: "Title\nSubtitle" }] },
      { runs: [{ text: "First " }, { text: "line\nsecond" }] },
      { runs: [{ text: "" }] },
    ];
    expect(paragraphTexts(editorText(doc))).toEqual(["Title\nSubtitle", "First line\nsecond", ""]);
  });

  test("agent/clock.ts fans out without per-tick array copies while preserving snapshot mutation semantics", () => {
    const code = src("agent/clock.ts");
    expect(code).not.toContain("for (const l of [...listeners])");

    let fire: (() => void) | null = null;
    let nowMs = 1000;
    let intervals = 0;
    const clock = createFrameClock(25, {
      now: () => nowMs,
      setInterval: (fn) => {
        intervals += 1;
        fire = fn;
        return intervals;
      },
      clearInterval: () => {
        fire = null;
      },
    });

    const seen: string[] = [];
    let unsubB = () => {};
    let unsubC = () => {};
    const unsubA = clock.subscribe((t) => {
      seen.push(`A:${t}`);
      if (t === 0.04) {
        // Unsubscribe B and add C mid-tick: current tick finishes B and skips C; next tick drops B and runs C.
        unsubB();
        unsubC = clock.subscribe((ct) => seen.push(`C:${ct}`));
      }
    });
    unsubB = clock.subscribe((t) => seen.push(`B:${t}`));

    expect(clock.running).toBe(true);
    nowMs = 1040;
    fire?.();
    expect(seen).toEqual(["A:0.04", "B:0.04"]);

    seen.length = 0;
    nowMs = 1080;
    fire?.();
    expect(seen).toEqual(["A:0.08", "C:0.08"]);

    clock.setPaused(true);
    expect(clock.running).toBe(false);
    clock.setPaused(false);
    expect(clock.running).toBe(true);

    unsubA();
    unsubC();
    expect(clock.running).toBe(false);
  });
});
