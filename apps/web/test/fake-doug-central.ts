import type { ApiClient } from "@dougbot/client";
import type {
  DougCentralActivity,
  DougCentralApi,
  DougCentralBriefing,
  DougCentralDecision,
  DougCentralOverview,
  DougCentralPrefsView,
  DougCentralRoute,
  DougCentralSendResult,
  DougCentralWorkspace,
} from "@dougbot/client/lib/doug-central";
import { ORG_ID, type seedState } from "./fake-api";

/**
 * Doug Central's API for the screen tests (docs/adr/doug-0212-doug-central.md): the answers a test sets, every call
 * recorded. Acme is the fake API's own workspace; Beta and Gama are two more the person is in.
 */
export const BETA_ID = "00000000-0000-4000-8000-0000000000b2";
export const GAMA_ID = "00000000-0000-4000-8000-0000000000b3";

type FakeState = ReturnType<typeof seedState>;

export function dougWorkspace(
  over: Partial<DougCentralWorkspace> & Pick<DougCentralWorkspace, "orgId" | "name">,
): DougCentralWorkspace {
  return {
    logo: null,
    color: "green",
    colorChosen: false,
    standing: "active",
    state: "ok",
    canTalk: true,
    doug: {
      agentId: `doug-${over.orgId.slice(-2)}`,
      name: "Doug",
      handle: "doug",
      dmChannelId: `dm-${over.orgId.slice(-2)}`,
    },
    activity: { working: 0, open: 0, dougWorking: false },
    decisions: 0,
    unread: 0,
    waiting: 0,
    lastMessage: null,
    ...over,
  };
}

export function dougDecision(
  over: Partial<DougCentralDecision> & Pick<DougCentralDecision, "targetId" | "orgId" | "title">,
): DougCentralDecision {
  const kind = over.kind ?? "approval";
  return {
    key: `${kind}:${over.targetId}`,
    kind,
    detail: null,
    outside: false,
    agent: { id: "agent-1", name: "Rosa" },
    client: null,
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    dueAt: null,
    risk: "low",
    actions: ["approve", "adjust", "refuse", "delegate"],
    review: false,
    open: { place: "conversation", channelId: "c-1", threadId: null, messageId: null, link: null },
    ...over,
  };
}

/** Three workspaces, each with its own Doug color: Acme green, Beta pink, Gama orange. */
export function threeWorkspaces(): DougCentralWorkspace[] {
  return [
    dougWorkspace({
      orgId: ORG_ID,
      name: "Acme",
      color: "green",
      decisions: 2,
      activity: { working: 1, open: 1, dougWorking: true },
    }),
    dougWorkspace({ orgId: BETA_ID, name: "Beta Comunicação e Marketing Digital", color: "pink", decisions: 1 }),
    dougWorkspace({ orgId: GAMA_ID, name: "Gama", color: "orange" }),
  ];
}

export interface FakeDougCentral {
  api: DougCentralApi;
  calls: { method: string; args: unknown[] }[];
  overview: DougCentralOverview;
  activity: DougCentralActivity;
  briefing: DougCentralBriefing;
  route: DougCentralRoute;
  /** What a send answers for each workspace: delivered unless the test says otherwise. */
  sendResult: (orgId: string) => DougCentralSendResult;
  /** A failed read of the overview (an error to throw), for the page's failure state. */
  overviewError: Error | null;
}

const prefsView = (p: Partial<DougCentralPrefsView> = {}): DougCentralPrefsView => ({
  enabled: true,
  offerDismissed: false,
  startHere: false,
  shouldOffer: false,
  ...p,
});

/**
 * Puts Doug Central on `api` and the person in Acme, Beta and Gama, as `GET /me` says. `prefs`: what `/me` and the
 * overview say of it (on by default).
 */
export function withDougCentral(
  api: ApiClient,
  state: FakeState,
  options: {
    prefs?: Partial<DougCentralPrefsView>;
    workspaces?: DougCentralWorkspace[];
    decisions?: DougCentralDecision[];
  } = {},
): FakeDougCentral {
  if (!state.me) throw new Error("signed in");
  const prefs = prefsView(options.prefs);
  const workspaces = options.workspaces ?? threeWorkspaces();
  state.me.organizations = [
    { id: ORG_ID, name: "Acme", role: "owner" as const },
    { id: BETA_ID, name: "Beta Comunicação e Marketing Digital", role: "member" as const },
    { id: GAMA_ID, name: "Gama", role: "member" as const },
  ].filter((o) => workspaces.some((w) => w.orgId === o.id) || o.id === ORG_ID);
  state.me.dougCentral = prefs;
  const now = new Date().toISOString();
  const fake: FakeDougCentral = {
    calls: [],
    overview: { workspaces, decisions: options.decisions ?? [], prefs, generatedAt: now },
    activity: {
      workspaces: workspaces.map((w) => ({
        orgId: w.orgId,
        standing: w.standing,
        state: w.state,
        inProgress: [],
        done: [],
        hidden: 0,
      })),
      generatedAt: now,
    },
    briefing: {
      lang: "pt",
      audioAvailable: false,
      generatedAt: now,
      chapters: workspaces.map((w) => ({
        orgId: w.orgId,
        name: w.name,
        color: w.color,
        standing: w.standing,
        state: w.state,
        facts: { decisions: w.decisions, inProgress: w.activity.working, done: 0, unread: w.unread },
        text: `Em ${w.name}, tudo andando.`,
        audio: false,
      })),
    },
    route: { mode: "none", orgIds: [], candidates: [] },
    sendResult: (orgId) => ({ orgId, ok: true, channelId: `dm-${orgId.slice(-2)}`, messageId: `m-${orgId.slice(-2)}` }),
    overviewError: null,
    api: undefined as unknown as DougCentralApi,
  };
  const call = (method: string, ...args: unknown[]) => fake.calls.push({ method, args });
  const view = (): DougCentralOverview => ({
    ...fake.overview,
    prefs: state.me?.dougCentral ?? fake.overview.prefs,
  });
  fake.api = {
    overview: async () => {
      call("overview");
      if (fake.overviewError) throw fake.overviewError;
      return structuredClone(view());
    },
    activity: async () => structuredClone(fake.activity),
    briefing: async () => structuredClone(fake.briefing),
    audioUrl: (orgId) => `/api/app/doug-central/briefing/${orgId}/audio`,
    route: async (text) => {
      call("route", text);
      return structuredClone(fake.route);
    },
    dispatch: async (input) => {
      call("dispatch", input);
      return input.orgIds.map((id) => fake.sendResult(id));
    },
    decide: async (input) => {
      call("decide", input);
      fake.overview = {
        ...fake.overview,
        decisions: fake.overview.decisions.filter((d) => !(d.orgId === input.orgId && d.targetId === input.targetId)),
      };
      return { orgId: input.orgId, kind: input.kind, targetId: input.targetId, status: input.decision };
    },
    delegate: async (input) => {
      call("delegate", input);
      const orgIds = [...new Set(input.items.map((i) => i.orgId))];
      return orgIds.map((id) => fake.sendResult(id));
    },
    setPrefs: async (patch) => {
      call("setPrefs", patch);
      const before = state.me?.dougCentral ?? prefs;
      const next = { ...before, ...patch };
      const shouldOffer = !next.enabled && !next.offerDismissed && before.shouldOffer;
      if (state.me) state.me.dougCentral = { ...next, shouldOffer };
      return { enabled: next.enabled, offerDismissed: next.offerDismissed, startHere: next.startHere };
    },
    setColor: async (orgId, color) => {
      call("setColor", orgId, color);
      fake.overview = {
        ...fake.overview,
        workspaces: fake.overview.workspaces.map((w) =>
          w.orgId === orgId ? { ...w, color: color ?? w.color, colorChosen: color !== null } : w,
        ),
      };
      return { color };
    },
  };
  (api as { dougCentral?: DougCentralApi }).dougCentral = fake.api;
  return fake;
}
