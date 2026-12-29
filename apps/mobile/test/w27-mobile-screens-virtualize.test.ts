import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { roleSeesBoard } from "@dougbot/client";
import { plainInline } from "@dougbot/client/lib/markdown";
import { ALL_ID, type ChatSession, earlierRows, sessionTitle } from "../src/features/chat/sessions-logic";
import { summaryLine } from "../src/features/sessions/session-summary";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");

/** Runs `fn` `iters` times after warmup and returns the median elapsed milliseconds. */
function medianMs(fn: () => void, iters = 15, warmup = 3): number {
  for (let i = 0; i < warmup; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < iters; i++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] ?? 0;
}

describe("Role membership linearization (EditRolesScreen & dashboards/parts)", () => {
  const ROLE_COUNT = 300;
  const roles = Array.from({ length: ROLE_COUNT }, (_, i) => ({
    id: `role-${i}`,
    name: `Role ${i}`,
    color: "indigo",
    icon: "shield",
  }));
  // Worst-case: 200 selected roles and 200 edit roles checked against 300 workspace roles.
  const roleIds = roles.filter((_, i) => i % 3 !== 0).map((r) => r.id);
  const editRoleIds = roles.filter((_, i) => i % 2 === 0).map((r) => r.id);
  const pick = { audience: "roles" as const, roleIds, editRoleIds };

  const beforeEditRoles = () =>
    roles.map((r) => ({
      id: r.id,
      sees: roleSeesBoard(pick, r.id),
      checked: pick.editRoleIds.includes(r.id),
    }));

  const afterEditRoles = () => {
    const editRoleSet = new Set(pick.editRoleIds);
    const visibleRoleSet = pick.audience === "roles" ? new Set(pick.roleIds) : null;
    return roles.map((r) => ({
      id: r.id,
      sees: visibleRoleSet !== null ? visibleRoleSet.has(r.id) : roleSeesBoard(pick, r.id),
      checked: editRoleSet.has(r.id),
    }));
  };

  const beforeAudienceChips = () => roles.map((r) => roleIds.includes(r.id));

  const afterAudienceChips = () => {
    const selectedRoleIds = new Set(roleIds);
    return roles.map((r) => selectedRoleIds.has(r.id));
  };

  test("O(R) Set lookups produce identical results to O(R^2) includes across 300 roles and all audience modes", () => {
    expect(afterEditRoles()).toEqual(beforeEditRoles());
    expect(afterAudienceChips()).toEqual(beforeAudienceChips());

    for (const audience of ["workspace", "roles", "private"] as const) {
      const board = { audience, roleIds };
      const visibleRoleSet = audience === "roles" ? new Set(roleIds) : null;
      for (const r of roles) {
        const fast = visibleRoleSet !== null ? visibleRoleSet.has(r.id) : roleSeesBoard(board, r.id);
        expect(fast).toBe(roleSeesBoard(board, r.id));
      }
    }
  });

  test("benchmark: O(R) Set lookup beats O(R^2) includes on 300 roles", () => {
    const RUNS = 40;
    const beforeMs = medianMs(() => {
      for (let i = 0; i < RUNS; i++) {
        beforeEditRoles();
        beforeAudienceChips();
      }
    });
    const afterMs = medianMs(() => {
      for (let i = 0; i < RUNS; i++) {
        afterEditRoles();
        afterAudienceChips();
      }
    });
    console.info(
      `[bench] roles-300x${RUNS}: BEFORE=${beforeMs.toFixed(3)}ms AFTER=${afterMs.toFixed(3)}ms (${(beforeMs / Math.max(afterMs, 0.001)).toFixed(1)}x)`,
    );
    expect(afterMs).toBeLessThan(beforeMs);
  });

  test("EditRolesScreen and dashboards/parts use Set + memoized rows without includes inside map", () => {
    const edit = src("features/dashboards/EditRolesScreen.tsx");
    expect(edit).toContain("useMemo(() => new Set(pick?.editRoleIds ?? []), [pick?.editRoleIds])");
    expect(edit).toContain("const visibleRoleSet = useMemo(");
    expect(edit).toContain("editRoleSet.has(r.id)");
    expect(edit).toContain("const EditRoleRow = memo(function EditRoleRow(");
    expect(edit).not.toContain("pick.editRoleIds.includes(");

    const parts = src("features/dashboards/parts.tsx");
    expect(parts).toContain("const selectedRoleIds = useMemo(() => new Set(draft.roleIds), [draft.roleIds]);");
    expect(parts).toContain("selectedRoleIds.has(r.id)");
    expect(parts).toContain("const RoleChip = memo(function RoleChip(");
    expect(parts).not.toContain("draft.roleIds.includes(r.id)");
  });
});

describe("AI accounts & backup ordering linearization (AiAccountsScreen & BackupAccountsScreen)", () => {
  const ACCOUNT_COUNT = 200;
  const MACHINE_COUNT = 100;

  const machines = Array.from({ length: MACHINE_COUNT }, (_, i) => ({
    id: `machine-${i}`,
    name: `Computer ${i}`,
  }));

  const accounts = Array.from({ length: ACCOUNT_COUNT }, (_, i) => ({
    id: `acct-${i}`,
    machineId: `machine-${i % MACHINE_COUNT}`,
    mine: i % 10 !== 0,
    useOrder: i < 140 ? 140 - i : null,
    status: i % 7 === 0 ? "signed_out" : "active",
    accountRole: i % 11 === 0 ? "primary" : "queue",
  }));

  const beforeMachineLookup = () => accounts.map((a) => machines.find((m) => m.id === a.machineId));

  const afterMachineLookup = () => {
    const machineById = new Map(machines.map((m) => [m.id, m]));
    return accounts.map((a) => machineById.get(a.machineId));
  };

  const beforeBackupPartition = () => {
    const mine = accounts.filter((a) => a.mine);
    const order = mine
      .filter((a) => typeof a.useOrder === "number")
      .sort((a, b) => (a.useOrder ?? 0) - (b.useOrder ?? 0));
    const rest = mine.filter(
      (a) => !order.includes(a) && a.status === "active" && (a.accountRole ?? "queue") === "queue",
    );
    return { order, rest };
  };

  const afterBackupPartition = () => {
    const order: typeof accounts = [];
    const rest: typeof accounts = [];
    for (const a of accounts) {
      if (!a.mine) continue;
      if (typeof a.useOrder === "number") {
        order.push(a);
      } else if (a.status === "active" && (a.accountRole ?? "queue") === "queue") {
        rest.push(a);
      }
    }
    order.sort((a, b) => (a.useOrder ?? 0) - (b.useOrder ?? 0));
    return { order, rest };
  };

  test("O(A+M) Map lookup and O(N) single-pass backup partition match O(A*M) and O(N^2) baselines exactly", () => {
    expect(afterMachineLookup()).toEqual(beforeMachineLookup());
    expect(afterBackupPartition()).toEqual(beforeBackupPartition());
  });

  test("benchmark: Map machine lookup & single-pass backup partition beat O(A*M) and O(N^2) on 200 accounts x 100 machines", () => {
    const RUNS = 50;
    const beforeMachineMs = medianMs(() => {
      for (let i = 0; i < RUNS; i++) beforeMachineLookup();
    });
    const afterMachineMs = medianMs(() => {
      for (let i = 0; i < RUNS; i++) afterMachineLookup();
    });
    const beforeBackupMs = medianMs(() => {
      for (let i = 0; i < RUNS; i++) beforeBackupPartition();
    });
    const afterBackupMs = medianMs(() => {
      for (let i = 0; i < RUNS; i++) afterBackupPartition();
    });
    console.info(
      `[bench] ai-machines-200x100x${RUNS}: BEFORE=${beforeMachineMs.toFixed(3)}ms AFTER=${afterMachineMs.toFixed(3)}ms (${(beforeMachineMs / Math.max(afterMachineMs, 0.001)).toFixed(1)}x)`,
    );
    console.info(
      `[bench] backup-order-200x${RUNS}: BEFORE=${beforeBackupMs.toFixed(3)}ms AFTER=${afterBackupMs.toFixed(3)}ms (${(beforeBackupMs / Math.max(afterBackupMs, 0.001)).toFixed(1)}x)`,
    );
    expect(afterMachineMs).toBeLessThan(beforeMachineMs);
    expect(afterBackupMs).toBeLessThan(beforeBackupMs);
  });

  test("AiAccountsScreen uses Map lookup + memoized cards; BackupAccountsScreen uses single-pass useMemo", () => {
    const ai = src("features/ai/AiAccountsScreen.tsx");
    expect(ai).toContain(
      "const machineById = useMemo(() => new Map((machines.data ?? []).map((m) => [m.id, m])), [machines.data]);",
    );
    expect(ai).toContain("machineById.get(a.machineId)");
    expect(ai).not.toContain("machines.data?.find(");
    expect(ai).toContain("const AccountCardItem = memo(function AccountCardItem(");
    expect(ai).toContain("const cards = useMemo(");

    const backup = src("features/ai/BackupAccountsScreen.tsx");
    expect(backup).toContain("const { order, rest } = useMemo(() => {");
    expect(backup).toContain('if (typeof a.useOrder === "number") {');
    expect(backup).not.toContain("!order.includes(a)");
    expect(backup).toContain("const orderLines = useMemo(");
  });
});

describe("SessionsSheet single-pass row & recap precomputation", () => {
  const SESSION_COUNT = 200;
  const sessions: ChatSession[] = [
    {
      id: "current",
      title: "Current session",
      startedAt: "2026-12-20T12:00:00.000Z",
      lastAt: null,
      current: true,
      summary: null,
    },
    ...Array.from({ length: SESSION_COUNT }, (_, i) => {
      const hour = String(i % 24).padStart(2, "0");
      const day = String(1 + (i % 19)).padStart(2, "0");
      const status = i % 2 === 0 ? "done" : i % 4 === 1 ? "pending" : "failed";
      return {
        id: i === SESSION_COUNT - 1 ? ALL_ID : `s-${i}`,
        title: i % 5 === 0 ? `Session ${i}` : null,
        startedAt: `2026-12-${day}T${hour}:15:00.000Z`,
        lastAt: null,
        current: false,
        summary: {
          status,
          title: null,
          text: status === "done" ? `Completed milestone ${i} with notes and follow-ups for the team.` : null,
          decisions: status === "done" ? [`Decision ${i}`] : [],
          openItems: status === "done" ? [`Open ${i}`] : [],
          files: status === "done" ? [`file-${i}.md`] : [],
        },
      } as ChatSession;
    }),
  ];

  const dayFmt = new Intl.DateTimeFormat("en", { weekday: "long", day: "numeric", month: "long" });
  const timeFmt = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" });
  const t = (key: string, opts?: Record<string, string>) => (opts?.day ? `${key}:${opts.day}` : key);
  const earlier = earlierRows({ sessions, tabs: [], baseId: "dm", channelId: "dm" });

  function runBefore() {
    let dayCalls = 0;
    let summaryCalls = 0;
    const whenDay = (iso: string) => {
      dayCalls++;
      return dayFmt.format(new Date(iso));
    };
    const whenTime = (iso: string) => timeFmt.format(new Date(iso));
    const callSummary = (s: ChatSession["summary"], max?: number) => {
      summaryCalls++;
      return summaryLine(s, max);
    };
    const titleOf = (s: ChatSession) =>
      sessionTitle(s) ??
      (s.id === ALL_ID
        ? t("mobile.vidro.chat.wholeConversation")
        : t("mobile.vidro.chat.sessionFrom", { day: whenDay(s.startedAt) }));
    const subOf = (s: ChatSession) => {
      const day = `${whenDay(s.startedAt)} · ${whenTime(s.startedAt)}`;
      const line =
        callSummary(s.summary, 90) ??
        (s.summary?.status === "pending"
          ? t("mobile.vidro.chat.sessionSummarizing")
          : s.summary?.status === "failed"
            ? t("mobile.vidro.chat.sessionSummaryFailed")
            : null);
      return line ? `${line} · ${day}` : day;
    };
    const rows = earlier.map((s) => ({
      id: s.id,
      title: titleOf(s),
      ...(s.id === ALL_ID ? {} : { sub: subOf(s) }),
    }));
    const hasRecaps = earlier.some((s) => callSummary(s.summary));
    const recaps = hasRecaps
      ? earlier
          .map((s) =>
            s.summary && callSummary(s.summary) ? { id: s.id, title: titleOf(s), summary: s.summary } : null,
          )
          .filter((r): r is NonNullable<typeof r> => r !== null)
      : [];
    return { rows, recaps, dayCalls, summaryCalls };
  }

  function runAfter() {
    let dayCalls = 0;
    let summaryCalls = 0;
    const whenDay = (iso: string) => {
      dayCalls++;
      return dayFmt.format(new Date(iso));
    };
    const whenTime = (iso: string) => timeFmt.format(new Date(iso));
    const callSummary = (s: ChatSession["summary"], max?: number) => {
      summaryCalls++;
      return summaryLine(s, max);
    };
    const rows: { id: string; title: string; sub?: string }[] = [];
    const recaps: { id: string; title: string; summary: NonNullable<ChatSession["summary"]> }[] = [];
    for (const s of earlier) {
      const named = sessionTitle(s);
      const day = s.id === ALL_ID ? "" : whenDay(s.startedAt);
      const title =
        named ??
        (s.id === ALL_ID ? t("mobile.vidro.chat.wholeConversation") : t("mobile.vidro.chat.sessionFrom", { day }));
      const line = callSummary(s.summary, 90);
      let sub: string | undefined;
      if (s.id !== ALL_ID) {
        const stamp = `${day} · ${whenTime(s.startedAt)}`;
        const note =
          line ??
          (s.summary?.status === "pending"
            ? t("mobile.vidro.chat.sessionSummarizing")
            : s.summary?.status === "failed"
              ? t("mobile.vidro.chat.sessionSummaryFailed")
              : null);
        sub = note ? `${note} · ${stamp}` : stamp;
      }
      rows.push({ id: s.id, title, ...(sub !== undefined ? { sub } : {}) });
      if (s.summary && line) {
        recaps.push({ id: s.id, title, summary: s.summary });
      }
    }
    return { rows, recaps, dayCalls, summaryCalls };
  }

  test("single-pass produces identical rows and recaps with strictly fewer formatter & summary calls", () => {
    const before = runBefore();
    const after = runAfter();
    expect(after.rows).toEqual(before.rows);
    expect(after.recaps).toEqual(before.recaps);
    console.info(
      `[bench] sessions-200-calls: dayCalls ${before.dayCalls}->${after.dayCalls}, summaryCalls ${before.summaryCalls}->${after.summaryCalls}`,
    );
    expect(after.dayCalls).toBeLessThan(before.dayCalls);
    expect(after.summaryCalls).toBeLessThan(before.summaryCalls);
  });

  test("benchmark: single-pass precomputation beats multi-pass on 200 sessions", () => {
    const beforeMs = medianMs(() => {
      runBefore();
    }, 15);
    const afterMs = medianMs(() => {
      runAfter();
    }, 15);
    console.info(
      `[bench] sessions-200: BEFORE=${beforeMs.toFixed(3)}ms AFTER=${afterMs.toFixed(3)}ms (${(beforeMs / Math.max(afterMs, 0.001)).toFixed(1)}x)`,
    );
    expect(afterMs).toBeLessThan(beforeMs);
  });

  test("SessionsSheet uses single-pass useMemo and memoized SessionRow & Recap", () => {
    const sheet = src("features/chat/SessionsSheet.tsx");
    expect(sheet).toContain("const { rows, recaps } = useMemo(() => {");
    expect(sheet).not.toContain("earlier.some(");
    expect(sheet).toContain("const SessionRow = memo(function SessionRow(");
    expect(sheet).toContain("const Recap = memo(function Recap(");
  });
});

describe("Virtualization, windowing & memoization invariants across all remaining screens", () => {
  test("PassageSheet virtualizes paragraphs with FlatList and memoized PassageRow", () => {
    const passage = src("features/chat/PassageSheet.tsx");
    expect(passage).toContain("<FlatList");
    expect(passage).not.toContain("<ScrollView");
    expect(passage).toContain("keyExtractor={passageKey}");
    expect(passage).toContain("initialNumToRender={");
    expect(passage).toContain("maxToRenderPerBatch={");
    expect(passage).toContain("windowSize={");
    expect(passage).toContain('removeClippedSubviews={Platform.OS === "android"}');
    expect(passage).toContain("nestedScrollEnabled");
    expect(passage).toContain("const PassageRow = memo(function PassageRow(");
  });

  test("PinsSheet virtualizes pinned messages with FlatList, memoized PinRow, and precomputed row models", () => {
    const pins = src("features/chat/PinsSheet.tsx");
    expect(pins).toContain("<FlatList");
    expect(pins).toContain("keyExtractor={pinKey}");
    expect(pins).toContain("initialNumToRender={");
    expect(pins).toContain("maxToRenderPerBatch={");
    expect(pins).toContain("windowSize={");
    expect(pins).toContain('removeClippedSubviews={Platform.OS === "android"}');
    expect(pins).toContain("nestedScrollEnabled");
    expect(pins).toContain("const PinRow = memo(function PinRow(");
    expect(pins).toContain("const rows = useMemo<PinRowItem[]>(");
    expect(pins).toContain("divider={index > 0}");
  });

  test("WidgetScreen memoizes formatted history window without nesting FlatList inside PushedLargeTitle", () => {
    const widget = src("features/dashboards/WidgetScreen.tsx");
    expect(widget).not.toContain("<FlatList");
    expect(widget).toContain("const HISTORY_SHOWN = 10;");
    expect(widget).toContain("const HISTORY_PAGE = 20;");
    expect(widget).toContain("const [historyLimit, setHistoryLimit] = useState(HISTORY_SHOWN);");
    expect(widget).toContain("const historyRows = useMemo<PreparedHistoryRow[]>(");
    expect(widget).toContain("const HistoryRow = memo(function HistoryRow(");
    expect(widget).toContain('label={t("widgets.seeMore")}');

    // Verify initial windowing work reduction on 200 history entries while small lists (<= 10) render in full.
    const updates = Array.from({ length: 200 }, (_, i) => ({
      id: `u-${i}`,
      status: "ok" as const,
      summary: `**Updated** metric #${i} with \`markdown\` details`,
      at: "2026-12-20T10:00:00.000Z",
    }));
    const fullMs = medianMs(() => {
      for (let r = 0; r < 20; r++) updates.map((u) => plainInline(u.summary));
    });
    const windowedMs = medianMs(() => {
      for (let r = 0; r < 20; r++) updates.slice(0, 10).map((u) => plainInline(u.summary));
    });
    console.info(
      `[bench] widget-history-200->10: BEFORE=${fullMs.toFixed(3)}ms AFTER=${windowedMs.toFixed(3)}ms (${(fullMs / Math.max(windowedMs, 0.001)).toFixed(1)}x)`,
    );
    expect(windowedMs).toBeLessThan(fullMs);
    expect(updates.slice(0, 10)).toHaveLength(10);
    expect(updates.slice(0, 5).slice(0, 10)).toHaveLength(5);
  });

  test("NewIssueForm memoizes picker rows, choices, and O(1) pickedKeys Set isolated from text inputs", () => {
    const form = src("features/issues/NewIssueForm.tsx");
    expect(form).toContain("const WhoChoiceRow = memo(function WhoChoiceRow(");
    expect(form).toContain("const ProjectChoiceRow = memo(function ProjectChoiceRow(");
    expect(form).toContain("const choices = useMemo<WhoChoiceItem[]>(");
    expect(form).toMatch(/const pickedKeys = useMemo\(\(\) => new Set\(who\.map\(/);
    expect(form).toContain("const toggleWho = useCallback(");
    expect(form).toContain("const selectProject = useCallback(");
    expect(form).toContain("const projectChoices = useMemo(");

    // Benchmark O(C*W) vs O(C+W) assignee checked lookup on 200 choices x 50 assignees.
    const choices = Array.from({ length: 200 }, (_, i) => ({ type: "agent" as const, id: `a-${i}` }));
    const who = choices.filter((_, i) => i % 4 === 0);
    const beforeWho = () => choices.map((a) => who.some((w) => w.type === a.type && w.id === a.id));
    const afterWho = () => {
      const pickedKeys = new Set(who.map((w) => `${w.type}:${w.id}`));
      return choices.map((a) => pickedKeys.has(`${a.type}:${a.id}`));
    };
    expect(afterWho()).toEqual(beforeWho());
    const beforeMs = medianMs(() => {
      for (let i = 0; i < 40; i++) beforeWho();
    });
    const afterMs = medianMs(() => {
      for (let i = 0; i < 40; i++) afterWho();
    });
    console.info(
      `[bench] new-issue-who-200x50: BEFORE=${beforeMs.toFixed(3)}ms AFTER=${afterMs.toFixed(3)}ms (${(beforeMs / Math.max(afterMs, 0.001)).toFixed(1)}x)`,
    );
    expect(afterMs).toBeLessThan(beforeMs);
  });

  test("doug-central/Roster virtualizes horizontal scrolling with FlatList and memoized RosterTile", () => {
    const roster = src("features/doug-central/Roster.tsx");
    expect(roster).toContain("<FlatList");
    expect(roster).not.toContain("<ScrollView");
    expect(roster).toContain("horizontal");
    expect(roster).toContain("showsHorizontalScrollIndicator={false}");
    expect(roster).toContain("keyExtractor={workspaceKey}");
    expect(roster).toContain("getItemLayout={getItemLayout}");
    expect(roster).toContain("initialNumToRender={5}");
    expect(roster).toContain('removeClippedSubviews={Platform.OS === "android"}');
    expect(roster).toContain("const RosterTile = memo(function RosterTile(");
    expect(roster).not.toContain("onTalk={() => onTalk(w.orgId)}");
    expect(roster).not.toContain("onActions={() => onActions(w.orgId)}");
  });
});
