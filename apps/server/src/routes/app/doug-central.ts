import { createHash } from "node:crypto";
import {
  bugReportDesk,
  cancelCouncil,
  createBriefingAudioCache,
  DOUG_CENTRAL_BODY_MAX,
  DOUG_CENTRAL_DELEGATE_MAX,
  DOUG_CENTRAL_INSTRUCTION_MAX,
  DOUG_CENTRAL_TARGETS_MAX,
  type DougCentralDeps,
  decideDougCentralDecision,
  delegateDougCentralDecisions,
  dispatchDougCentralMessage,
  dougCentralChapterAudio,
  getCouncilBoard,
  getDougCentralActivity,
  getDougCentralBriefing,
  getDougCentralOverview,
  hidesBugDesk,
  memoryJudging,
  saveDougCentralPrefs,
  setDougCentralColor,
  startCouncil,
  suggestDougCentralRoute,
  TooManyError,
} from "@dougbot/engine";
import { DOUG_COLORS } from "@dougbot/ui/brand/doug-colors";
import { DOUG_CENTRAL_DECISION_KINDS, DOUG_CENTRAL_RISKS } from "@dougbot/ui/doug-central";
import { PROACTIVE_TOPICS } from "@dougbot/ui/proactivity";
import { z } from "@hono/zod-openapi";
import { rangedResponse } from "../../http/byte-range";
import { apiError, errorResponse } from "../../http/errors";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  OrgParams,
  requireSession,
  sessionRoutes,
  whatsappVoiceOut,
} from "./context";

const tags = ["Doug Central"];

/** Weak ETag comparison for `If-None-Match` (RFC 9110 §13.1.2). */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header === etag) return true;
  const target = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const raw of header.split(",")) {
    const part = raw.trim();
    if (part === "*" || part === etag || (part.startsWith("W/") ? part.slice(2) : part) === target) return true;
  }
  return false;
}

const Seat = z.object({ orgId: z.uuid(), agentId: z.uuid(), model: z.string().min(1) });
const Candidate = Seat.extend({ name: z.string(), role: z.string() });
const Council = z
  .object({
    id: z.uuid(),
    question: z.string(),
    createdAt: z.string(),
    status: z.enum(["queued", "running", "done", "partial", "failed", "cancelled"]),
    members: z.array(Candidate.extend({ answer: z.string().nullable(), revision: z.string().nullable() })),
    agreement: z.string().nullable(),
    disagreement: z.string().nullable(),
    conclusion: z.string().nullable(),
  })
  .openapi("CentralCouncil");
const Board = z.object({ candidates: z.array(Candidate), councils: z.array(Council) }).openapi("CouncilBoard");

const Color = z.enum(DOUG_COLORS).openapi("DougColor");
const Standing = z.enum(["active", "hold", "suspended", "deleting"]).openapi({
  description: "Only `active` workspaces are acted on; `suspended` ones are not read.",
});
const Kind = z.enum(DOUG_CENTRAL_DECISION_KINDS);

const Prefs = z
  .object({
    enabled: z.boolean().openapi({ description: "You turned Doug Central on." }),
    offerDismissed: z.boolean().openapi({ description: "You said no to its offer: the apps don't offer it again." }),
    startHere: z.boolean().openapi({ description: "The apps open in Doug Central (only while it is on)." }),
  })
  .openapi("DougCentralPrefs");

const PrefsView = Prefs.extend({
  shouldOffer: z.boolean().openapi({
    description: "Offer Doug Central now: two or more workspaces you can work in, not on, never said no.",
  }),
}).openapi("DougCentralPrefsView");

const Workspace = z
  .object({
    orgId: z.uuid(),
    name: z.string(),
    logo: z.string().nullable(),
    color: Color,
    colorChosen: z.boolean(),
    standing: Standing,
    state: z.enum(["ok", "unavailable"]).openapi({
      description: "`unavailable`: its read failed or was slow; the other workspaces are unaffected.",
    }),
    canTalk: z.boolean().openapi({ description: "You may write to its Doug from Doug Central now." }),
    doug: z
      .object({ agentId: z.uuid(), name: z.string(), handle: z.string(), dmChannelId: z.uuid().nullable() })
      .nullable(),
    activity: z.object({ working: z.number().int(), open: z.number().int(), dougWorking: z.boolean() }),
    decisions: z.number().int(),
    initiatives: z.array(
      z.object({
        id: z.uuid(),
        agentId: z.uuid(),
        agentName: z.string(),
        topic: z.enum(PROACTIVE_TOPICS),
        text: z.string(),
        channelId: z.uuid().nullable(),
        messageId: z.uuid().nullable(),
        status: z.enum(["open", "digest"]),
        until: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
    unread: z.number().int(),
    waiting: z.number().int(),
    lastMessage: z.object({ id: z.uuid(), text: z.string(), at: z.string(), fromDoug: z.boolean() }).nullable(),
  })
  .openapi("DougCentralWorkspace");

const Decision = z
  .object({
    key: z.string(),
    kind: Kind,
    targetId: z.string(),
    orgId: z.uuid(),
    title: z.string(),
    detail: z.string().nullable(),
    outside: z.boolean().openapi({ description: "`detail` is outside text (a client's words): show it as such." }),
    agent: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    client: z.string().nullable(),
    createdAt: z.string(),
    dueAt: z.string().nullable(),
    risk: z.enum(DOUG_CENTRAL_RISKS),
    actions: z.array(z.enum(["approve", "adjust", "refuse", "delegate"])),
    review: z.boolean().openapi({ description: "It carries a draft to read before approving: open it first." }),
    open: z.object({
      place: z.enum(["conversation", "proposals", "portal"]),
      channelId: z.uuid().nullable(),
      threadId: z.uuid().nullable(),
      messageId: z.uuid().nullable(),
      link: z.string().nullable(),
    }),
  })
  .openapi("DougCentralDecision");

const Overview = z
  .object({
    workspaces: z.array(Workspace),
    decisions: z.array(Decision),
    prefs: PrefsView,
    generatedAt: z.string(),
  })
  .openapi("DougCentralOverview");

const Task = z
  .object({
    runId: z.uuid(),
    orgId: z.uuid(),
    agent: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    label: z.string().nullable(),
    status: z.string(),
    routine: z.string().nullable(),
    background: z.boolean(),
    betweenAgents: z.boolean(),
    channelId: z.uuid(),
    threadId: z.uuid().nullable(),
    at: z.string(),
    tool: z.string().nullable(),
  })
  .openapi("DougCentralTask");

const Activity = z
  .object({
    workspaces: z.array(
      z.object({
        orgId: z.uuid(),
        standing: Standing,
        state: z.enum(["ok", "unavailable"]),
        inProgress: z.array(Task),
        done: z.array(Task),
        hidden: z.number().int(),
      }),
    ),
    generatedAt: z.string(),
  })
  .openapi("DougCentralActivity");

const Briefing = z
  .object({
    lang: z.enum(["pt", "en"]),
    chapters: z.array(
      z.object({
        orgId: z.uuid(),
        name: z.string(),
        color: Color,
        standing: Standing,
        state: z.enum(["ok", "unavailable"]),
        facts: z.object({
          decisions: z.number().int(),
          inProgress: z.number().int(),
          done: z.number().int(),
          unread: z.number().int(),
        }),
        text: z.string().openapi({ description: "The chapter's words: the transcript, and what its audio says." }),
        audio: z.boolean().openapi({ description: "Its audio can be asked for." }),
      }),
    ),
    audioAvailable: z.boolean().openapi({ description: "False: the server has no voice; show the chapters' text." }),
    generatedAt: z.string(),
  })
  .openapi("DougCentralBriefing");

const SendResult = z
  .union([
    z.object({ orgId: z.uuid(), ok: z.literal(true), channelId: z.uuid(), messageId: z.uuid() }),
    z.object({ orgId: z.uuid(), ok: z.literal(false), code: z.string(), message: z.string() }),
  ])
  .openapi("DougCentralSendResult");

const ClientId = z.string().trim().min(1).max(64).optional().openapi({
  description: "Your key for this send: sending again with it writes nothing new in any workspace.",
});

const Route = z
  .object({
    mode: z.enum(["one", "several", "all", "none"]),
    orgIds: z.array(z.uuid()),
    candidates: z.array(
      z.object({
        orgId: z.uuid(),
        score: z.number(),
        reasons: z.array(z.enum(["name", "agent", "decision", "all"])),
      }),
    ),
  })
  .openapi("DougCentralRoute");

/**
 * Doug Central (docs/adr/doug-0212-doug-central.md): one person's command center over every workspace they are in,
 * through each workspace's Doug. Not under `/organizations/{orgId}`: every route reads the caller's own workspaces,
 * each one checked on its own with their permissions there.
 */
export function dougCentralRoutes(deps: AppDeps) {
  const { db, config, adapters } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/doug-central", requireSession(deps.auth));
  app.use("/doug-central/*", requireSession(deps.auth));
  const audioCache = createBriefingAudioCache();
  // Deduplicate concurrent TTS synthesis for the same user+org (e.g. Safari Range probes + playback or parallel tabs).
  const inFlightAudio = new Map<string, Promise<{ bytes: Uint8Array; mimeType: string; text: string }>>();
  const audioEtags = new WeakMap<Uint8Array, string>();

  const readDeps = (): DougCentralDeps => ({
    db,
    pubsub: adapters.pubsub,
    portal: adapters.approvalPortal,
    // The bug reports' desk is only `/reportabug` for whoever just reports there (docs/adr/doug-0064-report-a-bug.md).
    hidden: (m) => hidesBugDesk(bugReportDesk(config), m),
  });
  const actDeps = () => ({
    db,
    pubsub: adapters.pubsub,
    judge: deps.extras?.context?.judge,
    portal: adapters.approvalPortal,
    onError: (error: unknown, orgId: string) =>
      deps.log?.error("doug central: a workspace failed", {
        orgId,
        error: error instanceof Error ? error.message : String(error),
      }),
  });
  const voice = () => whatsappVoiceOut(config.ELEVENLABS_API_KEY, deps.extras?.wallet?.wallet);

  endpoints.get(
    "/doug-central",
    {
      summary: "Your workspaces, their Dougs, your pending decisions and personal follow-ups",
      description:
        "Each workspace is read on its own with your permissions there; a slow or failing one shows `state: unavailable` and the rest still answer. Decisions are the approvals and proposals you may decide and, in the workspace the Portal belongs to, a client's change requests, in one order (`compareDougCentralDecisions`).",
      responses: { 200: json(Overview), ...errors },
    },
    async (c) => c.json(await getDougCentralOverview(readDeps(), c.get("user").id), 200),
  );

  endpoints.get(
    "/doug-central/activity",
    {
      summary: "What each workspace's agents are on and finished in the last 24 hours",
      description: "As each workspace's task manager shows you (ADR 0128); work you may not see is only counted.",
      responses: { 200: json(Activity), ...errors },
    },
    async (c) => c.json(await getDougCentralActivity(readDeps(), c.get("user").id), 200),
  );

  endpoints.get(
    "/doug-central/briefing",
    {
      summary: "The round: one chapter per workspace, to read or to hear",
      description:
        "Each chapter's `text` is its transcript. With `audio`, `GET /doug-central/briefing/{orgId}/audio` speaks it; with `audioAvailable: false` the server has no voice and the apps show the text.",
      responses: { 200: json(Briefing), ...errors },
    },
    async (c) => c.json(await getDougCentralBriefing({ ...readDeps(), voice: voice() }, c.get("user").id), 200),
  );

  endpoints.get(
    "/doug-central/briefing/{orgId}/audio",
    {
      summary: "One workspace's chapter of the round, spoken",
      description:
        "An MP3 in the server's voice, paid as that workspace's voice is (Doug Wallet's, docs/adr/doug-0135-doug-wallet.md §8.6). Kept a while, so playing it again is free; at most 40 new recordings an hour per person (429). 404 `doug_central.audio_unavailable`: no voice here, read `text` instead.",
      request: { params: OrgParams },
      responses: {
        200: {
          description: "The chapter, spoken",
          content: { "audio/mpeg": { schema: z.string().openapi({ format: "binary" }) } },
        },
        429: errorResponse("Too many recordings for now"),
        ...errors,
      },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      const flightKey = `${userId}:${orgId}`;
      let pending = inFlightAudio.get(flightKey);
      if (!pending) {
        pending = dougCentralChapterAudio(
          { ...readDeps(), voice: voice(), cache: audioCache, rateLimiter: adapters.rateLimiter },
          userId,
          orgId,
        ).finally(() => {
          if (inFlightAudio.get(flightKey) === pending) inFlightAudio.delete(flightKey);
        });
        inFlightAudio.set(flightKey, pending);
      }
      const spoken = await pending;
      let etag = audioEtags.get(spoken.bytes);
      if (!etag) {
        etag = `"${createHash("sha256").update(spoken.bytes).digest("hex").slice(0, 16)}"`;
        audioEtags.set(spoken.bytes, etag);
      }
      if (etagMatches(c.req.header("if-none-match"), etag)) {
        return new Response(null, {
          status: 304,
          headers: { etag, "cache-control": "private, no-cache", "x-content-type-options": "nosniff" },
        }) as never;
      }
      return rangedResponse(spoken.bytes, c.req.header("range"), {
        "content-type": spoken.mimeType,
        etag,
        "cache-control": "private, no-cache",
        "x-content-type-options": "nosniff",
      }) as never;
    },
  );

  endpoints.post(
    "/doug-central/route",
    {
      summary: "Which workspaces' Dougs a message seems meant for (Automático)",
      description:
        "Rules in code over what you already see (your workspaces' names, their agents, the decisions waiting on you); no model reads the message and nothing is sent. You confirm or change the choice, then send with `POST /doug-central/dispatch`.",
      request: { body: body(z.object({ text: z.string().min(1).max(DOUG_CENTRAL_BODY_MAX) })) },
      responses: { 200: json(Route), ...errors },
    },
    async (c) => c.json(await suggestDougCentralRoute(readDeps(), c.get("user").id, c.req.valid("json").text), 200),
  );

  endpoints.post(
    "/doug-central/dispatch",
    {
      summary: "Send one message to the Doug of each workspace you chose",
      description:
        "Posted in your conversation with each workspace's Doug as if typed there, one workspace at a time: each Doug reads only its own copy, and a workspace that refuses (not open, you may not post or talk to its Doug) fails alone. The answer has one result per workspace, in the order asked.",
      request: {
        body: body(
          z.object({
            orgIds: z.array(z.uuid()).min(1).max(DOUG_CENTRAL_TARGETS_MAX),
            body: z.string().min(1).max(DOUG_CENTRAL_BODY_MAX),
            clientId: ClientId,
          }),
        ),
      },
      responses: { 200: json(z.object({ results: z.array(SendResult) })), ...errors },
    },
    async (c) => {
      const input = c.req.valid("json");
      const results = await dispatchDougCentralMessage(actDeps(), c.get("user").id, input);
      deps.wakeWorkers?.();
      return c.json({ results }, 200);
    },
  );

  endpoints.post(
    "/doug-central/decisions/decide",
    {
      summary: "Approve, adjust or refuse one decision, in its own workspace",
      description:
        "An approval is decided as its card decides it (who may decide is checked again), never with Aprovar sempre (ADR 0173); `adjust` refuses it with your words for the agent and needs `reason`. A proposal is accepted (`approve`) or refused. A client's change on the Portal is answered there or handed to the Doug.",
      request: {
        body: body(
          z.object({
            orgId: z.uuid(),
            kind: Kind,
            targetId: z.string().min(1).max(400),
            decision: z.enum(["approve", "adjust", "refuse"]),
            reason: z.string().max(DOUG_CENTRAL_INSTRUCTION_MAX).optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ orgId: z.uuid(), kind: Kind, targetId: z.string(), status: z.string() })),
        ...errors,
      },
    },
    async (c) => {
      const result = await decideDougCentralDecision(
        {
          db,
          pubsub: adapters.pubsub,
          memory: deps.extras?.context ? memoryJudging(deps.extras.context) : undefined,
          proposal: {
            blobs: deps.extras?.artifacts?.blobs,
            deletion: { hub: deps.extras?.sandbox?.machines?.hub ?? null, mail: adapters.mail },
          },
        },
        c.get("user").id,
        c.req.valid("json"),
      );
      deps.wakeWorkers?.();
      return c.json(result, 200);
    },
  );

  endpoints.post(
    "/doug-central/decisions/delegate",
    {
      summary: "Hand decisions to each one's workspace Doug",
      description:
        "One message per workspace, in your conversation with its Doug, naming only that workspace's decisions and your direction. The Doug acts on them with your permissions there, never more. A decision that doesn't wait on you fails its workspace's message; the others go.",
      request: {
        body: body(
          z.object({
            items: z
              .array(z.object({ orgId: z.uuid(), kind: Kind, targetId: z.string().min(1).max(400) }))
              .min(1)
              .max(DOUG_CENTRAL_DELEGATE_MAX),
            instruction: z.string().max(DOUG_CENTRAL_INSTRUCTION_MAX).optional(),
            clientId: ClientId,
          }),
        ),
      },
      responses: { 200: json(z.object({ results: z.array(SendResult) })), ...errors },
    },
    async (c) => {
      const results = await delegateDougCentralDecisions(actDeps(), c.get("user").id, c.req.valid("json"));
      deps.wakeWorkers?.();
      return c.json({ results }, 200);
    },
  );

  endpoints.put(
    "/doug-central/prefs",
    {
      summary: "Turn Doug Central on or off, say no to its offer, or open the apps in it",
      description: "Yours, across your workspaces and devices. Only the keys you send change.",
      request: { body: body(Prefs.partial()) },
      responses: { 200: json(Prefs), ...errors },
    },
    async (c) => c.json(await saveDougCentralPrefs(db, c.get("user").id, c.req.valid("json")), 200),
  );

  endpoints.put(
    "/doug-central/colors/{orgId}",
    {
      summary: "Choose the color of one workspace's Doug",
      description: "Stored as that workspace's `chatPrefs.dougColor`: yours alone, on every device.",
      request: { params: OrgParams, body: body(z.object({ color: Color })) },
      responses: { 200: json(z.object({ color: Color.nullable() })), ...errors },
    },
    async (c) => {
      const saved = await setDougCentralColor(
        db,
        c.get("user").id,
        c.req.valid("param").orgId,
        c.req.valid("json").color,
      );
      if (!saved) return apiError(c, 404, "doug_central.not_member", "That workspace isn't one of yours");
      return c.json(saved, 200);
    },
  );

  endpoints.delete(
    "/doug-central/colors/{orgId}",
    {
      summary: "Give one workspace's Doug its default color back",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ color: Color.nullable() })), ...errors },
    },
    async (c) => {
      const saved = await setDougCentralColor(db, c.get("user").id, c.req.valid("param").orgId, null);
      if (!saved) return apiError(c, 404, "doug_central.not_member", "That workspace isn't one of yours");
      return c.json(saved, 200);
    },
  );

  endpoints.get(
    "/doug-central/councils",
    {
      summary: "My available advisors and recent private councils",
      responses: { 200: json(Board), ...errors },
    },
    async (c) => c.json(await getCouncilBoard(readDeps(), c.get("user").id), 200),
  );
  endpoints.post(
    "/doug-central/councils",
    {
      summary: "Ask two or three agents for independent opinions and a recommendation in the background",
      request: {
        body: body(
          z.object({
            question: z.string().trim().min(1).max(2000),
            members: z.array(Seat).min(2).max(3),
            shareOpinions: z
              .boolean()
              .describe("Explicit consent to share anonymous opinions across the selected workspaces."),
          }),
        ),
      },
      responses: { 202: json(Council), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      if (!(await adapters.rateLimiter.consume(`doug-council:${userId}`, { limit: 12, windowMs: 3600000 })).allowed) {
        throw new TooManyError("Try another council later");
      }
      return c.json(await startCouncil(readDeps(), userId, c.req.valid("json")), 202);
    },
  );
  endpoints.post(
    "/doug-central/councils/{id}/cancel",
    {
      summary: "Cancel my pending council",
      request: { params: z.object({ id: z.uuid() }) },
      responses: { 200: json(Council), ...errors },
    },
    async (c) => c.json(await cancelCouncil(readDeps(), c.get("user").id, c.req.valid("param").id), 200),
  );

  return app;
}
