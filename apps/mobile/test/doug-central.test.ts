import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DougCentralDecision, DougCentralWorkspace } from "@dougbot/client/lib/doug-central";
import { decisionPlace, targetOrgIds } from "@dougbot/client/lib/doug-central-view";
import { DOUG_COLOR_HEX, DOUG_COLORS } from "@dougbot/ui/brand/doug-colors";
import { iconSvg } from "../src/brand/doug-icons.js";
import {
  CENTRAL_MAX_WIDTH,
  canSplit,
  centralLayout,
  SHEET_MAX_WIDTH,
  TABLET_MIN,
} from "../src/features/doug-central/layout";
import {
  centralFromUrl,
  centralHref,
  centralWs,
  chatOpens,
  colorsApart,
  delegableKeys,
  dougColorOf,
  dougHex,
  dougLogoXml,
  heroIndex,
  initiativeHref,
  offerShown,
  placeTarget,
  shownInCentralChat,
  startOffersCentral,
  startsInCentral,
  stepDecision,
  stillSelected,
  swipeStep,
  taskHref,
  toggled,
  voiceOrg,
  workspaceHref,
} from "../src/features/doug-central/logic";
import { appLinkFromUrl } from "../src/features/links/app-links";

/** Doug Central on the phone and the tablet (docs/adr/doug-0212-doug-central.md, addendum of the phone). */

const APP = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(APP, path), "utf8");

const ws = (over: Partial<DougCentralWorkspace> = {}): DougCentralWorkspace => ({
  orgId: "org-a",
  name: "Acme",
  logo: null,
  color: "green",
  colorChosen: false,
  standing: "active",
  state: "ok",
  canTalk: true,
  doug: { agentId: "doug-a", name: "Doug", handle: "doug", dmChannelId: "dm-a" },
  activity: { working: 0, open: 0, dougWorking: false },
  decisions: 0,
  unread: 0,
  waiting: 0,
  lastMessage: null,
  ...over,
});

const decision = (over: Partial<DougCentralDecision> = {}): DougCentralDecision => ({
  key: "approval:a1",
  kind: "approval",
  targetId: "a1",
  orgId: "org-a",
  title: "Publicar o post",
  detail: null,
  outside: false,
  agent: null,
  client: null,
  createdAt: "2026-12-18T10:00:00.000Z",
  dueAt: null,
  risk: "normal",
  actions: ["approve", "adjust", "delegate"],
  review: false,
  open: { place: "conversation", channelId: "c1", threadId: null, messageId: "m1", link: null },
  ...over,
});

const me = (orgs: number, prefs: Partial<NonNullable<Parameters<typeof offerShown>[0]>["dougCentral"]> | null) =>
  ({
    organizations: Array.from({ length: orgs }, (_, i) => ({ id: `o${i}`, name: `W${i}`, onboarding: null })),
    dougCentral:
      prefs === null
        ? undefined
        : { enabled: false, offerDismissed: false, startHere: false, shouldOffer: false, ...prefs },
  }) as unknown as Parameters<typeof offerShown>[0];

describe("the layout follows the window", () => {
  test("an iPhone at 375: a 2 × 2 grid of Dougs, the decision stacked, sheets from edge to edge", () => {
    const l = centralLayout(375, 812, 4);
    expect(l.device).toBe("phone");
    expect(l.roster).toEqual({ columns: 2, scroll: false, tileWidth: Math.floor((375 - 32 - 10) / 2) });
    expect(l.hero).toBe("stacked");
    expect(l.split).toBe(false);
    expect(l.sheetWidth).toBeNull();
    expect(l.contentWidth).toBe(375 - 32);
  });

  test("a large iPhone at 430 with six Dougs: one row that scrolls sideways, a third card peeking", () => {
    const l = centralLayout(430, 932, 6);
    expect(l.device).toBe("phone");
    expect(l.roster.scroll).toBe(true);
    expect(l.roster.columns).toBe(2);
    // Two cards and a slice of the third fit the column.
    expect(l.roster.tileWidth * 2 + 20).toBeLessThan(l.contentWidth);
    expect(l.roster.tileWidth * 3 + 20).toBeGreaterThan(l.contentWidth);
  });

  test("an iPad standing (768): four columns, the decision in two, no split even in a conversation", () => {
    const l = centralLayout(768, 1024, 5, true);
    expect(l.device).toBe("tablet");
    expect(l.roster).toMatchObject({ columns: 4, scroll: false });
    expect(l.hero).toBe("split");
    expect(l.split).toBe(false);
    expect(l.contentWidth).toBe(768 - 48);
    expect(l.sheetWidth).toBe(SHEET_MAX_WIDTH);
  });

  test("an iPad lying down (1024, 1194): the page at most 960, a conversation beside the list", () => {
    for (const [w, h] of [
      [1024, 768],
      [1194, 834],
    ] as const) {
      const page = centralLayout(w, h, 4);
      expect(page.device).toBe("tablet");
      expect(page.landscape).toBe(true);
      expect(page.contentWidth).toBeLessThanOrEqual(CENTRAL_MAX_WIDTH);
      expect(page.roster.columns).toBe(4);
      expect(page.split).toBe(false);
      const chat = centralLayout(w, h, 4, true);
      expect(chat.split).toBe(true);
      expect(chat.masterWidth).toBeGreaterThanOrEqual(340);
      expect(chat.masterWidth).toBeLessThanOrEqual(440);
      // The master column is a phone's: two Dougs a row, the decision stacked.
      expect(chat.roster.columns).toBe(2);
      expect(chat.hero).toBe("stacked");
    }
    expect(centralLayout(1194, 834).contentWidth).toBe(CENTRAL_MAX_WIDTH);
  });

  test("the breakpoints, and a phone lying down is still a phone", () => {
    expect(centralLayout(TABLET_MIN - 1, 1000).device).toBe("phone");
    expect(centralLayout(TABLET_MIN, 1000).device).toBe("tablet");
    expect(canSplit(899, 600)).toBe(false);
    expect(canSplit(900, 600)).toBe(true);
    expect(canSplit(1024, 1366)).toBe(false);
    const sideways = centralLayout(812, 375, 4, true);
    expect(sideways.split).toBe(false);
    // A size that isn't one (a window not measured yet) is a phone's.
    expect(centralLayout(Number.NaN, 0).device).toBe("phone");
  });
});

describe("each workspace's Doug wears its own color", () => {
  test("the logo is the app icon's peeking Doug in that color, and an unknown color is the brand's green", () => {
    for (const c of DOUG_COLORS) {
      expect(dougLogoXml(c)).toBe(iconSvg({ ground: "day", color: c, face: "normal", pose: "peek" }));
      expect(dougHex(c)).toBe(DOUG_COLOR_HEX[c]);
    }
    expect(dougColorOf("magenta")).toBe("green");
    expect(dougColorOf(undefined)).toBe("green");
    expect(dougLogoXml("nope")).toBe(dougLogoXml("green"));
    expect(new Set(DOUG_COLORS.map(dougLogoXml)).size).toBe(DOUG_COLORS.length);
  });

  test("no two Dougs repeat a color until there are more than eight", () => {
    expect(colorsApart([ws({ color: "green" }), ws({ color: "pink" })])).toBe(true);
    expect(colorsApart([ws({ color: "green" }), ws({ color: "green" })])).toBe(false);
    const nine = [...DOUG_COLORS, "green" as const].map((color) => ws({ color }));
    expect(colorsApart(nine)).toBe(true);
  });
});

describe("ways in and out", () => {
  test("the route and its `ws`, only an id", () => {
    expect(centralHref()).toBe("/central");
    expect(centralHref("org_1")).toBe("/central?ws=org_1");
    expect(centralHref("../etc")).toBe("/central");
    expect(centralWs("abc-1")).toBe("abc-1");
    expect(centralWs(["a"])).toBeNull();
    expect(centralWs("a/b")).toBeNull();
  });

  test("a link to Doug Central: the app's scheme, the website and the bare path", () => {
    expect(centralFromUrl("dougbot://central")).toBe("/central");
    expect(centralFromUrl("dougbot://central?ws=org_9")).toBe("/central?ws=org_9");
    expect(centralFromUrl("https://dougbot.app/central?ws=org_9")).toBe("/central?ws=org_9");
    expect(centralFromUrl("/central?ws=%2E%2E")).toBe("/central");
    expect(centralFromUrl("/central/")).toBe("/central");
    expect(centralFromUrl("https://dougbot.app/centrality")).toBeNull();
    expect(centralFromUrl("dougbot://chat/abc")).toBeNull();
    expect(appLinkFromUrl("https://dougbot.app/central?ws=org_9")).toEqual({ href: "/central?ws=org_9" });
    expect(appLinkFromUrl("https://dougbot.app/central")).toEqual({ href: "/central" });
  });

  test("the system's links go through it before expo-router reads them", () => {
    const intent = read("app/+native-intent.tsx");
    expect(intent).toContain("centralFromUrl(path)");
  });

  test("a follow-up opens its own workspace at the message, or the DM when it has no message yet", () => {
    expect(initiativeHref("o2", { channelId: "c2", messageId: "m2" })).toBe(workspaceHref("o2", "/chat/c2?m=m2"));
    expect(initiativeHref("o2", { channelId: "c2", messageId: null })).toBe(workspaceHref("o2", "/chat/c2"));
    expect(initiativeHref("o2", { channelId: null, messageId: "m2" })).toBeNull();
    expect(initiativeHref("o2", { channelId: "../chat", messageId: null })).toBeNull();
  });

  test("another workspace's screen opens through /link, which switches to it first", () => {
    expect(workspaceHref("o2", "/chat/c1")).toBe("/link?org=o2&to=%2Fchat%2Fc1");
    expect(workspaceHref("o2", "//evil")).toBe("/link?org=o2&to=%2F");
    expect(placeTarget(decisionPlace(decision()))).toEqual({ href: workspaceHref("org-a", "/chat/c1?m=m1") });
    expect(
      placeTarget(
        decisionPlace(
          decision({ open: { place: "conversation", channelId: "c1", threadId: "t1", messageId: "m1", link: null } }),
        ),
      ),
    ).toEqual({ href: workspaceHref("org-a", "/chat/c1?thread=t1") });
    expect(
      placeTarget(
        decisionPlace(
          decision({
            open: { place: "proposals", channelId: null, threadId: null, messageId: null, link: null },
          }),
        ),
      ),
    ).toEqual({ href: workspaceHref("org-a", "/proposals") });
    expect(
      placeTarget(
        decisionPlace(
          decision({
            kind: "proposal",
            targetId: "p-correction",
            open: { place: "proposals", channelId: null, threadId: null, messageId: null, link: null },
          }),
        ),
      ),
    ).toEqual({ href: workspaceHref("org-a", "/proposals?proposal=p-correction") });
    expect(
      placeTarget(
        decisionPlace(
          decision({
            kind: "portal",
            open: { place: "portal", channelId: null, threadId: null, messageId: null, link: "https://p.x/p/1" },
          }),
        ),
      ),
    ).toEqual({ web: "https://p.x/p/1" });
    expect(
      placeTarget(
        decisionPlace(
          decision({
            kind: "portal",
            open: { place: "portal", channelId: null, threadId: null, messageId: null, link: "javascript:x" },
          }),
        ),
      ),
    ).toEqual({ href: workspaceHref("org-a", "/portal") });
    expect(taskHref({ orgId: "o3", channelId: "c9", threadId: "t9" })).toBe(workspaceHref("o3", "/chat/c9?thread=t9"));
  });

  test("the route is in the stack, draws its own bar with a way back, and the switcher and Ao abrir o app lead to it", () => {
    expect(read("app/(app)/_layout.tsx")).toMatch(/<Stack\.Screen name="central" options=\{/);
    expect(read("app/(app)/central.tsx")).toContain("DougCentralScreen");
    expect(read("src/features/doug-central/DougCentralScreen.tsx")).toMatch(/onBack=\{back\}/);
    expect(read("src/features/me/WorkspacesSheet.tsx")).toContain("showsDougCentralEntry");
    expect(read("src/features/me/PreferencePages.tsx")).toContain("startOffersCentral");
    expect(read("src/features/me/useStart.ts")).toContain("startsInCentral");
  });
});

describe("the offer and Ao abrir o app", () => {
  test("offered with two workspaces or more while the server says so, never once skipped here", () => {
    expect(offerShown(me(2, { shouldOffer: true }), false)).toBe(true);
    expect(offerShown(me(2, { shouldOffer: true }), true)).toBe(false);
    expect(offerShown(me(1, { shouldOffer: true }), false)).toBe(false);
    expect(offerShown(me(3, { shouldOffer: false }), false)).toBe(false);
    // A server without Doug Central offers nothing.
    expect(offerShown(me(3, null), false)).toBe(false);
    expect(offerShown(undefined, false)).toBe(false);
  });

  test("Doug Central is a start choice with two workspaces; the app opens there only while it's on and chosen", () => {
    expect(startOffersCentral(me(2, {}))).toBe(true);
    expect(startOffersCentral(me(1, {}))).toBe(false);
    expect(startOffersCentral(me(4, null))).toBe(false);
    expect(startsInCentral(me(2, { enabled: true, startHere: true }))).toBe(true);
    expect(startsInCentral(me(2, { enabled: false, startHere: true }))).toBe(false);
    expect(startsInCentral(me(1, { enabled: true, startHere: true }))).toBe(false);
    expect(startsInCentral(null)).toBe(false);
  });
});

describe("the triage", () => {
  const list = [decision({ key: "a" }), decision({ key: "b" }), decision({ key: "c", actions: ["approve"] })];

  test("a swipe left brings the next decision, right the one before; a short drag is no swipe", () => {
    expect(swipeStep(-120, 0, 375)).toBe(1);
    expect(swipeStep(120, 0, 375)).toBe(-1);
    expect(swipeStep(-30, 0, 375)).toBe(0);
    expect(swipeStep(-20, -900, 375)).toBe(1);
    expect(swipeStep(-10, -900, 375)).toBe(0);
    expect(swipeStep(Number.NaN, 0, 375)).toBe(0);
    // A wider card asks for a longer drag.
    expect(swipeStep(-120, 0, 960)).toBe(0);
  });

  test("the decision in front and its neighbours, going round", () => {
    expect(heroIndex(list, null)).toBe(0);
    expect(heroIndex(list, "b")).toBe(1);
    expect(heroIndex(list, "gone")).toBe(0);
    expect(stepDecision(list, 0, 1)?.key).toBe("b");
    expect(stepDecision(list, 0, -1)?.key).toBe("c");
    expect(stepDecision(list, 2, 1)?.key).toBe("a");
    expect(stepDecision([], 0, 1)).toBeNull();
  });

  test("a batch: toggled, kept to what still waits, only the delegable", () => {
    const one = toggled(new Set(), "a");
    expect([...one]).toEqual(["a"]);
    expect([...toggled(one, "a")]).toEqual([]);
    expect([...stillSelected(new Set(["a", "gone"]), list)]).toEqual(["a"]);
    expect(delegableKeys(list)).toEqual(["a", "b"]);
  });
});

describe("talking to the Dougs", () => {
  const a = ws({ orgId: "a" });
  const b = ws({ orgId: "b", color: "pink" });
  const held = ws({ orgId: "c", standing: "hold", canTalk: false });

  test("live voice: the chosen Doug, else the only one open, else the person picks", () => {
    expect(voiceOrg({ mode: "one", orgId: "b" }, [a, b])).toBe("b");
    expect(voiceOrg({ mode: "auto" }, [a, held])).toBe("a");
    expect(voiceOrg({ mode: "all" }, [a, b])).toBeNull();
  });

  test("a send never reaches a workspace that can't take it", () => {
    expect(targetOrgIds({ mode: "all" }, [a, b, held])).toEqual(["a", "b"]);
    expect(targetOrgIds({ mode: "several", orgIds: ["c", "b"] }, [a, b, held])).toEqual(["b"]);
  });

  test("a Doug's conversation opens only where it can be read", () => {
    expect(chatOpens(a)).toBe(true);
    expect(chatOpens(ws({ doug: null }))).toBe(false);
    expect(chatOpens(ws({ state: "unavailable" }))).toBe(false);
    expect(chatOpens(ws({ standing: "suspended" }))).toBe(false);
  });

  test("the conversation shows main messages with words, never a run's quiet first line", () => {
    expect(shownInCentralChat({ threadId: null, body: "Oi", meta: {} })).toBe(true);
    expect(shownInCentralChat({ threadId: "t", body: "Oi" })).toBe(false);
    expect(shownInCentralChat({ threadId: null, body: "  " })).toBe(false);
    expect(shownInCentralChat({ threadId: null, body: "Já vou", meta: { ack: true } })).toBe(false);
  });
});

describe("the look (docs/adr/doug-0057-redesign-vidro-celular.md)", () => {
  const files = [
    "DougCentralScreen.tsx",
    "Day.tsx",
    "FollowUps.tsx",
    "Council.tsx",
    "ToolList.tsx",
    "DougMark.tsx",
    "Roster.tsx",
    "Triage.tsx",
    "Sheets.tsx",
    "Briefing.tsx",
    "Command.tsx",
    "DougChat.tsx",
    "Offer.tsx",
  ].map((f) => [f, read(`src/features/doug-central/${f}`)] as const);

  test("cards are static glass: no box shadow, no blur of their own; words go through t()", () => {
    for (const [name, source] of files) {
      expect({ name, shadow: /boxShadow|shadowOpacity|elevation:/.test(source) }).toEqual({ name, shadow: false });
      expect({ name, blur: /BlurView|expo-blur/.test(source) }).toEqual({ name, blur: false });
    }
  });

  test("a link leaves only through the app's one opener, and the presence dot sits outside the Doug's eyes", () => {
    for (const [name, source] of files)
      expect({ name, opener: /Linking\.openURL|openBrowserAsync/.test(source) }).toEqual({ name, opener: false });
    const mark = read("src/features/doug-central/DougMark.tsx");
    expect(mark).toContain("PresenceBadge");
    // The corner above the head (rule 7): top and right, never bottom.
    expect(mark).toMatch(/top: -/);
    expect(mark).not.toMatch(/bottom: -/);
  });

  test("the account owns the draft, inactive tabs don't fetch, and opinions stay selectable plain text", () => {
    const central = read("src/features/doug-central/DougCentralScreen.tsx");
    const council = read("src/features/doug-central/Council.tsx");
    const day = read("src/features/doug-central/Day.tsx");
    expect(central).toContain("key={useMeId()}");
    expect(central).toContain('panel === "day" ? <Day');
    expect(central).toContain('enabled={panel === "council"}');
    expect(council).toContain("useDougCouncil(enabled)");
    expect(council).toContain('accessibilityRole="checkbox"');
    expect(council).toContain("checked={shareOpinions}");
    expect(council).toContain("<Text selectable>{member.answer}</Text>");
    expect(council).toContain("<Text selectable>{member.revision}</Text>");
    expect(council).not.toMatch(/WebView|Markdown|openLink/);
    expect(day).toContain("useDougCentralDay(from.toISOString(), to.toISOString())");
    expect(day).toContain("{ orgId: task.orgId, id: task.id }");
    expect(day).toContain("task.canComplete");
  });

  test("the workspace's name sits small and quiet under each Doug", () => {
    const mark = read("src/features/doug-central/DougMark.tsx");
    expect(mark).toMatch(/fontSize: 10\b/);
  });

  test("the round's audio plays through the app's one player, the decisions' actions are thumb-sized", () => {
    expect(read("src/features/doug-central/Briefing.tsx")).toContain("startPlayback");
    expect(read("src/features/doug-central/Triage.tsx")).toMatch(/minHeight: 44/);
  });
});
