import { describe, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentStatus, AiStatus, Person } from "@dougbot/client";
import type { TFunction } from "i18next";
import { ANDROID_LIVE_BLUR, androidLiveBlurEnabled } from "../src/ui/android/glass-android";

const kept = new Map<string, string>();
mock.module("expo-secure-store", () => ({
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  getItemAsync: async (key: string) => kept.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void kept.set(key, value),
  deleteItemAsync: async (key: string) => void kept.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));
mock.module("react-native", () => ({
  Platform: { OS: "android" },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
}));
mock.module("@/providers/org", () => ({ useOrg: () => ({ orgId: "o1" }) }));
mock.module("@/providers/realtime", () => ({ useRealtime: () => ({ connection: null }) }));
mock.module("@/ui", () => ({
  haptics: { light: () => undefined },
  rememberAgentLooks: () => undefined,
  useTheme: () => ({ colors: {} }),
  useToast: () => () => undefined,
}));

const { presenceOf } = await import("../src/features/status/hooks");

const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");

describe("Android Conversas scroll-performance invariants", () => {
  test("live GPU blur is disabled over scrolling lists on every Android SDK version", () => {
    expect(ANDROID_LIVE_BLUR).toBe(false);
    for (const v of [28, 30, 31, 33, 34, 35, 36]) {
      expect(androidLiveBlurEnabled("android", v)).toBe(false);
    }
    expect(androidLiveBlurEnabled("ios", 35)).toBe(false);
    expect(androidLiveBlurEnabled("web", 99)).toBe(false);
  });

  test("presenceOf module cache keeps the exact same object reference per org & inputs and invalidates on change", () => {
    const t = ((k: string) => k) as unknown as TFunction;
    const people: Person[] = [{ userId: "u1", presence: "online", status: null } as unknown as Person];
    const agents: AgentStatus[] = [
      { agentId: "a1", working: false, status: null, work: null } as unknown as AgentStatus,
    ];
    const ai = { agents: [] } as unknown as AiStatus;

    const first = presenceOf("org-scroll-1", people, agents, ai, t, "pt-BR");
    const second = presenceOf("org-scroll-1", people, agents, ai, t, "pt-BR");
    expect(second).toBe(first);
    expect(first.person("u1")?.presence).toBe("online");
    expect(first.agent("a1")).not.toBeNull();

    // Changing any input rebuilds the cache entry.
    const nextPeople = [...people];
    expect(presenceOf("org-scroll-1", nextPeople, agents, ai, t, "pt-BR")).not.toBe(first);
    const reloaded = presenceOf("org-scroll-1", people, agents, ai, t, "en");
    expect(reloaded).not.toBe(first);
    expect(presenceOf("org-scroll-2", people, agents, ai, t, "en")).not.toBe(reloaded);
  });

  test("ChatsScreen hoists row env in isolated provider, memoizes LegendList inputs, deduplicates scrollY, and pools rows without key/SwipeRow", () => {
    const chats = src("features/chats/ChatsScreen.tsx");
    expect(chats).toContain("<ChatsRowEnvContext.Provider value={rowEnv}>");
    expect(chats).toContain("<ChatsRowEnvProvider");
    expect(chats).toContain("const virtualItems: ChatsVirtualItem[] = useMemo(");
    expect(chats).toContain("const renderVirtualItem = useCallback(");
    expect(chats).toContain("const androidHeader = useMemo(");
    expect(chats).toContain("const listContentStyle = useMemo(");
    expect(chats).toContain("if (clamped === lastScrollYRef.current) return;");
    expect(chats).toContain("maintainVisibleContentPosition={false}");
    expect(chats).not.toContain("warmBotAvatarBitmaps(");

    const rowCase = chats.slice(chats.indexOf('case "row":'), chats.indexOf('case "see-all":'));
    expect(rowCase).toContain("<ConversationRowView");
    expect(rowCase).not.toContain("key={");
    expect(rowCase).not.toContain("<SwipeRow");
  });

  test("ConversationRowView & Face reuse ChatsRowEnvContext with zero redundant query hooks in PresentAgentFace", () => {
    const row = src("features/chats/ConversationRowView.tsx");
    expect(row).toContain("useChatsRowEnv()");
    expect(row).toContain("ConversationRowCore");
    expect(row).toContain("ConversationRowStandalone");
    // Inside ConversationRowCore, thread and agent work use the hoisted env instead of calling useNow/useAgentWorkLine.
    const core = row.slice(row.indexOf("function ConversationRowCore("), row.indexOf("function RowTrigger("));
    expect(core).not.toContain("useAgentWorkLine(");
    expect(core).not.toContain("useNow(");
    expect(core).not.toContain("useDirectory(");
    expect(core).not.toContain("usePresenceOf(");
    expect(core).not.toContain("useAiLimits(");

    const face = src("features/shared/Face.tsx");
    expect(face).toContain("useChatsRowEnv()");
    expect(face).toContain("export const Face = memo(");
    expect(face).toContain("export const AgentFace = memo(");
    const presentCore = face.slice(
      face.indexOf("function PresentAgentFaceCore("),
      face.indexOf("export function agentBadgeInset("),
    );
    // PresentAgentFace already has shown?.presence — it must pass it directly to WithPresence, not via Badged.
    expect(presentCore).toContain("<WithPresence");
    expect(presentCore).not.toContain("<Badged");
  });

  test("PresenceBadge uses native Views (no Svg except dashed, no borderWidth) and ListRow is memoized without Android press fn", () => {
    const badge = src("ui/PresenceBadge.tsx");
    expect(badge).toContain("export const PresenceBadge = memo(");
    expect(badge).toContain("export const WithPresence = memo(");
    expect(badge).not.toContain("borderWidth:");
    // Only the dashed ("hidden") fallback renders <Svg.
    expect(badge.match(/<Svg\b/g)?.length).toBe(1);

    const listRow = src("ui/ListRow.tsx");
    expect(listRow).toContain("export const ListRow = memo(");
    expect(listRow).toContain("ANDROID ? rowStyle : ({ pressed }) =>");
  });

  test("BotVivoMobile never imports RN Image (Fresco) and uses cached Glide ExpoImage sources", () => {
    const bot = src("agent/BotVivoMobile.tsx");
    expect(bot).not.toMatch(/import\s*\{[^}]*\bImage\b[^}]*\}\s*from\s*"react-native"/);
    expect(bot).toContain('import { Image as ExpoImage } from "expo-image";');
    expect(bot).toContain("peekBotAvatarUri(bitmapKey)");
    expect(bot).toContain("cachedAvatarSource(uri)");
    expect(bot).toContain("export function warmBotAvatarBitmaps(");
    expect(bot).toContain("export function resolveAndroidBotAvatarPath(");
  });
});

test("cached agent and member lines expire on read even before the next poll", () => {
  const t = ((k: string) => k) as unknown as TFunction;
  const at = Date.parse("2026-01-01T12:00:00Z");
  const clock = spyOn(Date, "now");
  try {
    const agents: AgentStatus[] = [null, new Date(at).toISOString()].map((until, i) => ({
      agentId: String(i),
      activeAt: null,
      presence: "online",
      status: { by: "self", emoji: null, text: "At lunch", kind: null, subject: null, until },
    }));
    clock.mockReturnValue(at - 1);
    const people: Person[] = agents.map(({ agentId, status }) => ({
      userId: agentId,
      name: "Ada",
      email: "ada@example.com",
      image: null,
      role: "member",
      joinedAt: new Date(0).toISOString(),
      lastSeenAt: null,
      online: true,
      presence: "busy",
      status: { text: "At lunch", emoji: null, until: status?.until ?? null },
      handle: "ada",
      timezone: "UTC",
    }));
    const shown = presenceOf("expiry", people, agents, undefined, t, "en");
    for (const delta of [-1, 0, 1, 60_000]) {
      clock.mockReturnValue(at + delta);
      expect(shown.person("0")?.status?.text).toBe("At lunch");
      expect(shown.person("1")?.status).toBe(delta < 0 ? people[1]?.status : null);
      expect(shown.person("1")?.presence).toBe("busy");
      expect(shown.agent("0")?.line?.text).toBe("At lunch");
      expect(shown.agent("1")?.line?.text ?? null).toBe(delta < 0 ? "At lunch" : null);
    }
  } finally {
    clock.mockRestore();
  }
});
