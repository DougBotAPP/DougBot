import { describe, expect, test } from "bun:test";
import {
  createHttpApi,
  type DougCentralDecision,
  type DougCentralOverview,
  type DougCentralWorkspace,
  delegateItems,
  mergeDougCentralOverviews,
  routeSelection,
  sendOutcome,
  withoutDougCentralDecision,
} from "../src/index";

/** docs/adr/doug-0212-doug-central.md */

const workspace = (orgId: string, over: Partial<DougCentralWorkspace> = {}): DougCentralWorkspace => ({
  orgId,
  name: orgId,
  logo: null,
  color: "green",
  colorChosen: false,
  standing: "active",
  state: "ok",
  canTalk: true,
  doug: { agentId: `doug-${orgId}`, name: "Doug", handle: "doug", dmChannelId: null },
  activity: { working: 0, open: 0, dougWorking: false },
  decisions: 1,
  unread: 0,
  waiting: 0,
  lastMessage: null,
  ...over,
});

const decision = (orgId: string, id: string, over: Partial<DougCentralDecision> = {}): DougCentralDecision => ({
  key: `approval:${id}`,
  kind: "approval",
  targetId: id,
  orgId,
  title: id,
  detail: null,
  outside: false,
  agent: null,
  client: null,
  createdAt: "2026-12-18T10:00:00.000Z",
  dueAt: null,
  risk: "medium",
  actions: ["approve", "adjust", "refuse", "delegate"],
  review: false,
  open: { place: "conversation", channelId: null, threadId: null, messageId: null, link: null },
  ...over,
});

const overview = (workspaces: DougCentralWorkspace[], decisions: DougCentralDecision[]): DougCentralOverview => ({
  workspaces,
  decisions,
  prefs: { enabled: true, offerDismissed: false, startHere: false, shouldOffer: false },
  generatedAt: "2026-12-18T10:00:00.000Z",
});

describe("Doug Central's rules in the apps", () => {
  test("a send starts only with workspaces she may still write to", () => {
    const list = [workspace("a"), workspace("b", { canTalk: false }), workspace("c", { state: "unavailable" })];
    expect(routeSelection({ mode: "all", orgIds: ["a", "b", "c"], candidates: [] }, list)).toEqual(["a"]);
    expect(routeSelection({ mode: "none", orgIds: [], candidates: [] }, list)).toEqual([]);
  });

  test("a send's outcome, and what can be handed over", () => {
    expect(
      sendOutcome([
        { orgId: "a", ok: true, channelId: "c1", messageId: "m1" },
        { orgId: "b", ok: false, code: "org.paused", message: "on hold" },
      ]),
    ).toEqual({ sent: ["a"], failed: [{ orgId: "b", code: "org.paused" }] });
    expect(delegateItems([decision("a", "1"), decision("b", "2", { actions: ["approve"] })])).toEqual([
      { orgId: "a", kind: "approval", targetId: "1" },
    ]);
  });

  test("several accounts merge without mixing keys, in the one triage order", () => {
    const due = (h: number) => new Date(Date.UTC(2026, 11, 18, h)).toISOString();
    const merged = mergeDougCentralOverviews([
      { source: "ana@pc", overview: overview([workspace("a")], [decision("a", "1", { dueAt: due(15) })]) },
      {
        source: "ana@work",
        overview: overview([workspace("a")], [decision("a", "1", { dueAt: due(12) }), decision("a", "2")]),
      },
    ]);
    expect(merged.workspaces.map((w) => `${w.source}/${w.orgId}`)).toEqual(["ana@pc/a", "ana@work/a"]);
    expect(merged.decisions.map((d) => d.key)).toEqual([
      "ana@work|approval:1",
      "ana@pc|approval:1",
      "ana@work|approval:2",
    ]);
  });

  test("a decided decision leaves the triage and its workspace's count", () => {
    const before = overview(
      [workspace("a", { decisions: 2 }), workspace("b")],
      [decision("a", "1"), decision("b", "1")],
    );
    const after = withoutDougCentralDecision(before, { orgId: "a", kind: "approval", targetId: "1" });
    expect(after.decisions.map((d) => d.orgId)).toEqual(["b"]);
    expect(after.workspaces.map((w) => w.decisions)).toEqual([1, 1]);
    expect(withoutDougCentralDecision(before, { orgId: "a", kind: "proposal", targetId: "1" })).toBe(before);
    expect(withoutDougCentralDecision(undefined, { orgId: "a", kind: "approval", targetId: "1" })).toBeUndefined();
  });
});

describe("Doug Central's API", () => {
  test("each call's method and path; a color given back is a DELETE; the audio is an address", async () => {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ method: init.method ?? "GET", url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const body = url.endsWith("/dispatch") || url.endsWith("/delegate") ? { results: [] } : { color: null };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const api = createHttpApi({ fetch, baseUrl: "https://doug.example/" });
    const central = api.dougCentral;
    if (!central) throw new Error("no Doug Central");
    expect(central.audioUrl("o 1")).toBe("https://doug.example/api/app/doug-central/briefing/o%201/audio");
    await central.overview();
    await central.activity();
    await central.briefing();
    await central.route("oi");
    expect(await central.dispatch({ orgIds: ["a"], body: "oi", clientId: "k" })).toEqual([]);
    await central.decide({ orgId: "a", kind: "approval", targetId: "1", decision: "adjust", reason: "x" });
    expect(await central.delegate({ items: [{ orgId: "a", kind: "approval", targetId: "1" }] })).toEqual([]);
    await central.setPrefs({ enabled: true });
    await central.setColor("a", "blue");
    await central.setColor("a", null);
    const base = "https://doug.example/api/app/doug-central";
    expect(calls.map((c) => `${c.method} ${c.url.replace(base, "")}`)).toEqual([
      "GET ",
      "GET /activity",
      "GET /briefing",
      "POST /route",
      "POST /dispatch",
      "POST /decisions/decide",
      "POST /decisions/delegate",
      "PUT /prefs",
      "PUT /colors/a",
      "DELETE /colors/a",
    ]);
    expect(calls[4]?.body).toEqual({ orgIds: ["a"], body: "oi", clientId: "k" });
    expect(calls[8]?.body).toEqual({ color: "blue" });
  });
});

test("the private council uses the account routes and sends only the selected seats", async () => {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const api = createHttpApi({
    baseUrl: "https://doug.example",
    fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const input = {
    question: "Launch?",
    members: [
      { orgId: "a", agentId: "1", model: "Sonnet" },
      { orgId: "b", agentId: "2", model: "Gemini" },
    ],
    shareOpinions: true,
  };
  if (!api.dougCouncil) throw new Error("Missing council client");
  await api.dougCouncil.read();
  await api.dougCouncil.start(input);
  await api.dougCouncil.cancel("a/b");
  const url = "https://doug.example/api/app/doug-central/councils";
  expect(calls).toEqual([
    { url, method: "GET", body: undefined },
    { url, method: "POST", body: input },
    { url: `${url}/a%2Fb/cancel`, method: "POST", body: {} },
  ]);
});
