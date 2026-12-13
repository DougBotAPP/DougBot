import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { featureKeysEn } from "../../src/features/i18n/keys.en";
import { featureKeysPtBR } from "../../src/features/i18n/keys.pt-BR";
import { FEATURES } from "../../src/features/i18n/locales";
import {
  buildWatchPayload,
  DEFAULT_WATCH_SETTINGS,
  NO_WATCH,
  parseWatchMessage,
  payloadFingerprint,
  signedOutWatchPayload,
  WATCH_AGENTS_MAX,
  type WatchAgentInput,
  type WatchOpenOnPhone,
  type WatchPayloadInput,
  watchAgentsOf,
  watchOpenOnPhoneHref,
  watchSettingsFrom,
  watchStateOf,
  watchStatusOf,
} from "../../src/features/watch/logic";

const APP = join(import.meta.dir, "../..");

const agent = (id: string, extra: Partial<WatchAgentInput> = {}): WatchAgentInput => ({
  id,
  name: id.toUpperCase(),
  handle: id,
  role: null,
  color: "#ABCDEF",
  rightHand: false,
  ...extra,
});

const input = (extra: Partial<WatchPayloadInput> = {}): WatchPayloadInput => ({
  server: "https://dougbot.example",
  cookie: "session=1",
  org: { id: "org1", name: "Acme" },
  me: { id: "u1", name: "Ana" },
  brand: "DougBot",
  language: "pt-BR",
  agents: [agent("a"), agent("doug", { rightHand: true }), agent("b")],
  dms: [
    { channelId: "c-b", with: { type: "agent", id: "b" }, unread: 3, preview: "  Pronto,\n enviei  " },
    { channelId: "c-p", with: { type: "person", id: "a" }, unread: 9 },
  ],
  statuses: [
    { agentId: "a", status: { text: "Revisando o post" }, working: true },
    { agentId: "b", status: null, work: { state: "approval" } },
  ],
  settings: DEFAULT_WATCH_SETTINGS,
  liveVoice: { available: true, engine: "house" },
  voiceMessages: true,
  ...extra,
});

describe("the watch's choices", () => {
  test("whatever was stored reads as choices", () => {
    expect(watchSettingsFrom(null)).toEqual(DEFAULT_WATCH_SETTINGS);
    expect(watchSettingsFrom("{broken")).toEqual(DEFAULT_WATCH_SETTINGS);
    expect(watchSettingsFrom("[]")).toEqual(DEFAULT_WATCH_SETTINGS);
    expect(watchSettingsFrom(JSON.stringify({ defaultAgentId: "a", approvalsOnWatch: false }))).toEqual({
      defaultAgentId: "a",
      approvalsOnWatch: false,
    });
    expect(watchSettingsFrom(JSON.stringify({ defaultAgentId: "", approvalsOnWatch: "no" }))).toEqual(
      DEFAULT_WATCH_SETTINGS,
    );
  });
});

describe("the agents on the wrist", () => {
  test("the chosen one first, then the right hand, then the app's order", () => {
    const list = watchAgentsOf(input().agents, [], [], "b");
    expect(list.map((a) => a.id)).toEqual(["b", "doug", "a"]);
    expect(watchAgentsOf(input().agents, [], [], null).map((a) => a.id)).toEqual(["doug", "a", "b"]);
  });

  test("each with its conversation, unread count, work and one-line preview", () => {
    const [, a, b] = watchAgentsOf(input().agents, input().dms, input().statuses, null);
    expect(a).toMatchObject({ id: "a", dmChannelId: null, unreadCount: 0, status: "working" });
    expect(a?.statusLine).toBe("Revisando o post");
    expect(b).toMatchObject({ id: "b", dmChannelId: "c-b", unreadCount: 3, status: "waiting" });
    expect(b?.lastMessagePreview).toBe("Pronto, enviei");
    expect(b?.color).toBe("#abcdef");
  });

  test("never more than the watch lists", () => {
    const many = Array.from({ length: WATCH_AGENTS_MAX + 5 }, (_, i) => agent(`a${i}`));
    expect(watchAgentsOf(many, [], [], null)).toHaveLength(WATCH_AGENTS_MAX);
  });

  test("where an agent's work stands, in the watch's words", () => {
    expect(watchStatusOf(undefined)).toBe("idle");
    expect(watchStatusOf({ agentId: "x", status: null, work: { state: "you" } })).toBe("waiting");
    expect(watchStatusOf({ agentId: "x", status: null, work: { state: "queued" } })).toBe("queued");
    expect(watchStatusOf({ agentId: "x", status: null, working: true })).toBe("working");
    expect(watchStatusOf({ agentId: "x", status: null, work: { state: "later" } })).toBe("idle");
  });
});

describe("the payload", () => {
  test("carries the session, the workspace and who the watch opens on", () => {
    const p = buildWatchPayload(input());
    expect(p).toMatchObject({
      signedOut: false,
      serverUrl: "https://dougbot.example",
      cookie: "session=1",
      orgId: "org1",
      orgName: "Acme",
      userId: "u1",
      locale: "pt-BR",
      defaultAgentId: "doug",
      liveVoiceAvailable: true,
      liveVoiceEngine: "house",
      voiceMessagesAllowed: true,
      approvalsOnWatch: true,
    });
    expect(p.defaultChannelId).toBeUndefined();
  });

  test("a chosen agent that left falls back to the right hand", () => {
    const gone = buildWatchPayload(input({ settings: { defaultAgentId: "zz", approvalsOnWatch: false } }));
    expect(gone.defaultAgentId).toBe("doug");
    expect(gone.approvalsOnWatch).toBe(false);
    const chosen = buildWatchPayload(input({ settings: { defaultAgentId: "b", approvalsOnWatch: true } }));
    expect(chosen).toMatchObject({ defaultAgentId: "b", defaultChannelId: "c-b" });
  });

  test("without a session or a workspace the watch is signed out, with no name or cookie", () => {
    for (const p of [buildWatchPayload(input({ cookie: "" })), buildWatchPayload(input({ org: null }))]) {
      expect(p).toEqual(signedOutWatchPayload());
    }
    expect(JSON.stringify(signedOutWatchPayload())).toBe('{"signedOut":true}');
  });

  test("the same state is the same fingerprint, a change is another", () => {
    expect(payloadFingerprint(buildWatchPayload(input()))).toBe(payloadFingerprint(buildWatchPayload(input())));
    expect(payloadFingerprint(buildWatchPayload(input()))).not.toBe(
      payloadFingerprint(buildWatchPayload(input({ voiceMessages: false }))),
    );
  });
});

describe("what the watch asks", () => {
  test("a sync and a call handed to the phone", () => {
    expect(parseWatchMessage({ action: "sync" })).toEqual({ type: "sync" });
    expect(parseWatchMessage({ payload: JSON.stringify({ type: "sync" }) })).toEqual({ type: "sync" });
    expect(parseWatchMessage({ action: "handoffCall", orgId: "org1", agentId: "a" })).toEqual({
      type: "handoffCall",
      orgId: "org1",
      agentId: "a",
    });
    expect(parseWatchMessage({ action: "handoffCall", orgId: "", agentId: "a" })).toEqual({
      type: "handoffCall",
      orgId: null,
      agentId: "a",
    });
  });

  test("anything else is unknown", () => {
    for (const m of [null, "sync", {}, { action: "handoffCall" }, { payload: "{nope" }, { action: "erase" }])
      expect(parseWatchMessage(m)).toEqual({ type: "unknown" });
  });

  test("the watch asks the phone to open what only it can do", () => {
    expect(
      parseWatchMessage({
        action: "openOnPhone",
        orgId: "org1",
        kind: "browser_handoff",
        channelId: "c1",
        threadId: "",
        handoffId: "h1",
        approvalId: 7,
      }),
    ).toEqual({
      type: "openOnPhone",
      orgId: "org1",
      kind: "browser_handoff",
      channelId: "c1",
      threadId: null,
      handoffId: "h1",
      approvalId: null,
    });
    expect(parseWatchMessage({ payload: JSON.stringify({ type: "openOnPhone", kind: "secret_request" }) })).toEqual({
      type: "openOnPhone",
      orgId: null,
      kind: "secret_request",
      channelId: null,
      threadId: null,
      handoffId: null,
      approvalId: null,
    });
  });

  test("where the phone opens it", () => {
    const open = (extra: Partial<WatchOpenOnPhone>): WatchOpenOnPhone => ({
      type: "openOnPhone",
      orgId: "org1",
      kind: null,
      channelId: null,
      threadId: null,
      handoffId: null,
      approvalId: null,
      ...extra,
    });
    // A sign-in in a browser: its conversation with the card in control, the thread kept; alone, its own screen.
    expect(watchOpenOnPhoneHref(open({ kind: "browser_handoff", channelId: "c1", handoffId: "h1" }))).toBe(
      "/chat/c1?handoff=h1",
    );
    expect(
      watchOpenOnPhoneHref(open({ kind: "browser_handoff", channelId: "c1", threadId: "t1", handoffId: "h1" })),
    ).toBe("/chat/c1?thread=t1&handoff=h1");
    expect(watchOpenOnPhoneHref(open({ kind: "browser_handoff", handoffId: "h1" }))).toBe("/handoff/h1");
    // A password or code: the conversation it was asked in.
    expect(watchOpenOnPhoneHref(open({ kind: "secret_request", channelId: "c1", threadId: "t1" }))).toBe(
      "/chat/c1?thread=t1",
    );
    expect(watchOpenOnPhoneHref(open({ kind: "secret_request", channelId: "c1" }))).toBe("/chat/c1");
    expect(watchOpenOnPhoneHref(open({ kind: "approval", approvalId: "a1", channelId: "c1" }))).toBe("/approval/a1");
    // An id that isn't one never reaches a path.
    expect(
      watchOpenOnPhoneHref(open({ kind: "browser_handoff", channelId: "../x", handoffId: "h/1", threadId: "t?1" })),
    ).toBe("/activity");
    expect(
      watchOpenOnPhoneHref(open({ kind: "browser_handoff", channelId: "c1", handoffId: "h1", threadId: "t?1" })),
    ).toBe("/chat/c1?handoff=h1");
    expect(watchOpenOnPhoneHref(open({ kind: "approval", approvalId: "a 1" }))).toBe("/activity");
    expect(watchOpenOnPhoneHref(open({ kind: "secret_request" }))).toBe("/activity");
  });

  test("how the watch stands", () => {
    expect(watchStateOf(NO_WATCH)).toBe("unsupported");
    expect(watchStateOf({ ...NO_WATCH, supported: true })).toBe("unpaired");
    expect(watchStateOf({ ...NO_WATCH, supported: true, paired: true })).toBe("noApp");
    expect(watchStateOf({ supported: true, paired: true, watchAppInstalled: true, reachable: false })).toBe("away");
    expect(watchStateOf({ supported: true, paired: true, watchAppInstalled: true, reachable: true })).toBe("connected");
  });
});

describe("the watch's place in the app", () => {
  test("every language has the watch's words, the product's name kept as a placeholder", () => {
    const keysOf = (tree: unknown, prefix = ""): string[] =>
      Object.entries(tree as Record<string, unknown>).flatMap(([k, v]) =>
        typeof v === "string" ? [`${prefix}${k}`] : keysOf(v, `${prefix}${k}.`),
      );
    const en = keysOf(featureKeysEn.watch).sort();
    expect(keysOf(featureKeysPtBR.watch).sort()).toEqual(en);
    for (const [code, strings] of Object.entries(FEATURES)) {
      const watch = (strings as Record<string, unknown>).watch as Record<string, unknown>;
      expect({ code, keys: keysOf(watch).sort() }).toEqual({ code, keys: en });
      expect({ code, title: watch.title }).toEqual({ code, title: "{{watch}}" });
      expect(String(watch.approvals)).toContain("{{watch}}");
    }
  });

  test("Você opens it only on a build that carries the watch, and the route is pushed", () => {
    const me = readFileSync(join(APP, "src/features/me/MeScreen.tsx"), "utf8");
    expect(me).toMatch(/watchBridge\.available\(\) \? \(\s*<GroupedRow\s+key="watch"/);
    const layout = readFileSync(join(APP, "app/(app)/_layout.tsx"), "utf8");
    expect(layout).toContain('<Stack.Screen name="me/watch" options={{ ...pushed, ...scrollUnder }} />');
    expect(layout).toContain("<WatchInbox />");
  });

  test("the last sign-out wipes the watch's session", () => {
    const account = readFileSync(join(APP, "src/features/account/index.ts"), "utf8");
    expect(account).toMatch(/if \(last\) \{\s*\/\/[^\n]*\n\s*clearWatchSession\(\);/);
    const root = readFileSync(join(APP, "app/_layout.tsx"), "utf8");
    expect(root).toContain("useWatchSignedOut(!signedIn && !session.pending);");
  });

  test("the home stage dims cleanly into an always-on front-face view on reduced luminance", () => {
    const home = readFileSync(join(APP, "targets/watch/Views/VoiceHomeView.swift"), "utf8");
    expect(home).toContain("@Environment(\\.isLuminanceReduced)");
    expect(home).toContain("dimmed: isLuminanceReduced");
    expect(home).toContain("isDimmed: isLuminanceReduced");
    expect(home).toContain("if !isLuminanceReduced");
  });
});
