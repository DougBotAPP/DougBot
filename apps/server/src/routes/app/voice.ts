import { SPEECH_KEY_PROVIDERS } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import {
  acceptVoiceClip,
  dictateVoice,
  isAgentesCloud,
  MAX_MESSAGE_LENGTH,
  NotFoundError,
  pinnedOwner,
  requireChannelAccess,
  requirePermission,
  type SpeechSettings,
  ValidationError,
  VOICE_MAX_BYTES,
  type VoiceDeps,
  voiceAllowed,
  voiceClipAudio,
  voiceOn,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { rangedResponse } from "../../http/byte-range";
import { apiError, errorResponse } from "../../http/errors";
import { matchesIfNoneMatch } from "../../http/etag";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  fromExtensionPanel,
  json,
  OrgParams,
  requireSession,
  security,
  sessionRoutes,
} from "./context";

const tags = ["Chat"];

/** Multipart overhead allowed on top of the recording. */
const MULTIPART_SLACK_BYTES = 64 * 1024;
const SENDS_PER_PERSON = { limit: 30, windowMs: 60_000 };
/** Limits checking keys through this server, so it can't test keys in bulk. */
const KEY_WRITES = { limit: 10, windowMs: 60_000 };

const ChannelParams = OrgParams.extend({ channelId: z.uuid() });
const ClipParams = OrgParams.extend({ clipId: z.uuid() });
// The count is the engine's to refuse (`message.too_many_attachments`), as for a typed message.
const AttachmentIds = z.array(z.uuid());
// The voice eraser (ADR 0100, addendum 2026-12-15): the bounds of what is parsed; the engine checks each correction.
const Review = z.object({
  said: z.string().max(MAX_MESSAGE_LENGTH * 2),
  fixes: z
    .array(
      z.object({
        kind: z.enum(["name", "price", "date", "time", "quantity"]),
        start: z.number().int().min(0),
        end: z.number().int().min(1),
        from: z.string().max(200),
        to: z.string().max(200),
      }),
    )
    .max(40),
});

const VOICE_CACHE_CONTROL = "private, max-age=300";
const DAY_MS = 24 * 3600_000;

function audioResponse(c: Context, audio: Uint8Array, contentType: string, etag: string) {
  return rangedResponse(audio, c.req.header("range"), {
    "content-type": contentType,
    etag,
    "cache-control": VOICE_CACHE_CONTROL,
    "x-content-type-options": "nosniff",
  });
}

/**
 * Voice messages (ADR 0100): the app sends the finished recording and shows it at once; the message arrives over the
 * socket when its words are ready, or `voice.dropped` on the sender's topic when nothing was said.
 */
export function voiceRoutes(deps: AppDeps) {
  const { adapters } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  app.use(
    "/organizations/:orgId/channels/:channelId/voice",
    bodyLimit({
      maxSize: VOICE_MAX_BYTES + MULTIPART_SLACK_BYTES,
      onError: (c) => apiError(c, 413, "voice.too_large", "The recording is too large"),
    }),
  );
  app.use(
    "/organizations/:orgId/channels/:channelId/voice/dictate",
    bodyLimit({
      maxSize: VOICE_MAX_BYTES + MULTIPART_SLACK_BYTES,
      onError: (c) => apiError(c, 413, "voice.too_large", "The recording is too large"),
    }),
  );
  const voice = (): VoiceDeps => {
    const v = deps.extras?.voice;
    if (!v) throw new NotFoundError();
    return v;
  };

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/voice",
    {
      summary: "Send a voice message: the recording is kept and its message follows",
      description:
        "Answers once the recording is stored. The message comes over the socket with `clientId`; `voice.dropped` " +
        "on the person's topic means nothing was said. A resend with the same `clientId` writes nothing new.",
      request: {
        params: ChannelParams,
        body: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: z.object({
                file: z.any().openapi({ type: "string", format: "binary", description: "The recording." }),
                durationMs: z.coerce.number().int().positive(),
                peaks: z.string().max(10_000).optional().openapi({ description: "JSON array of the wave, 0 to 1." }),
                clientId: z.string().min(1).max(64),
                threadId: z.uuid().optional(),
                replyTo: z.uuid().optional(),
                tabLink: z.uuid().optional().openapi({
                  description:
                    "Said in the DougBot panel on that tab (docs/adr/doug-0079-person-browser.md, addendum 2026-12-11): its message comes from the browser, as a typed one with `fromBrowser`.",
                }),
                panelSession: z
                  .enum(["true"])
                  .optional()
                  .openapi({ description: "With `tabLink` and no `threadId`: the take starts a panel session." }),
                language: z
                  .string()
                  .max(8)
                  .optional()
                  .openapi({ description: "The app's language (`pt`, `en`): a hint for engines that take one." }),
                // Only a bound on what is parsed: the limit people are told is the engine's (`message.too_long`).
                text: z
                  .string()
                  .max(MAX_MESSAGE_LENGTH * 10)
                  .optional()
                  .openapi({
                    description: `Typed beside the take, up to ${MAX_MESSAGE_LENGTH} characters: the message's \`body\` starts with it, then a blank line, then the words, and \`meta.voice.text\` holds it.`,
                  }),
                attachments: z.string().max(4000).optional().openapi({
                  description:
                    "JSON array of file (artifact) ids you uploaded or of this channel, as a typed message's `attachments`: stored as the message's `meta.artifacts`.",
                }),
                review: z
                  .string()
                  .max(MAX_MESSAGE_LENGTH * 4)
                  .optional()
                  .openapi({
                    description:
                      "JSON `{ said, fixes }`: the words read back from `…/voice/dictate` and the facts put right (names, prices, dates, quantities, times; `voice.bad_review` otherwise). The corrected words are the message's `body`, posted at once with no second transcription; `meta.voice.fixes` lists them.",
                  }),
              }),
            },
          },
        },
      },
      responses: {
        202: json(z.object({ clipId: z.uuid() }), "Stored; its words are on the way"),
        ...errors,
        409: errorResponse("Voice messages are off (`voice.unavailable`)"),
        413: errorResponse("The recording is too large (`voice.too_large`)"),
        429: errorResponse("Too many (`voice_limit`, `rate_limited`)"),
      },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const form = c.req.valid("form");
      const user = c.get("user");
      if (!(await adapters.rateLimiter.consume(`voice:${user.id}`, SENDS_PER_PERSON)).allowed) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const file: unknown = form.file;
      if (!(file instanceof File)) throw new ValidationError("send the recording in the field file", "voice.bad_type");
      let ids: unknown = null;
      try {
        ids = JSON.parse(form.attachments ?? "[]");
      } catch {
        ids = null;
      }
      const attachments = AttachmentIds.safeParse(ids);
      if (!attachments.success) {
        throw new ValidationError("attachments is a JSON array of file ids", "message.attachment_not_found");
      }
      let peaks: unknown = [];
      try {
        peaks = JSON.parse(form.peaks ?? "[]");
      } catch {
        peaks = [];
      }
      let review: z.infer<typeof Review> | null = null;
      if (form.review) {
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(form.review);
        } catch {
          parsed = null;
        }
        const checked = Review.safeParse(parsed);
        if (!checked.success) throw new ValidationError("review is { said, fixes }", "voice.bad_review");
        review = checked.data;
      }
      try {
        const accepted = await acceptVoiceClip(voice(), user.id, orgId, channelId, {
          audio: new Uint8Array(await file.arrayBuffer()),
          contentType: file.type,
          durationMs: form.durationMs,
          peaks,
          clientId: form.clientId,
          threadId: form.threadId ?? null,
          // Said in the extension's panel: from the person's browser, with or without the panel's tab link.
          browser: form.tabLink
            ? { tabLink: form.tabLink, ...(form.panelSession === "true" ? { panelSession: true } : {}) }
            : fromExtensionPanel(c.req.raw.headers)
              ? {}
              : null,
          replyTo: form.replyTo ?? null,
          language: form.language ?? null,
          text: form.text ?? null,
          attachments: attachments.data,
          review,
        });
        deps.wakeWorkers?.();
        return c.json(accepted, 202);
      } catch (error) {
        if (error instanceof ValidationError) {
          if (error.code === "voice.limit") return apiError(c, 429, "voice_limit", error.message);
          if (error.code === "voice.unavailable") return apiError(c, 409, error.code, error.message);
          if (error.code === "voice.too_large") return apiError(c, 413, error.code, error.message);
        }
        throw error;
      }
    },
  );

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/voice/dictate",
    {
      summary: "Dictate: the words of a recording, back as text for the field",
      description:
        "Nothing is stored or posted: the app puts the words in its field, to read and send as text. Counts toward " +
        "the same fair use as voice messages. An empty `text` means nothing was said.",
      request: {
        params: ChannelParams,
        body: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: z.object({
                file: z.any().openapi({ type: "string", format: "binary", description: "The recording." }),
                durationMs: z.coerce.number().int().positive(),
                language: z
                  .string()
                  .max(8)
                  .optional()
                  .openapi({ description: "The app's language (`pt`, `en`): a hint for engines that take one." }),
              }),
            },
          },
        },
      },
      responses: {
        200: json(z.object({ text: z.string() }), "The words said"),
        ...errors,
        409: errorResponse("Voice is off (`voice.unavailable`)"),
        413: errorResponse("The recording is too large (`voice.too_large`)"),
        429: errorResponse("Too many (`voice_limit`, `rate_limited`)"),
        503: errorResponse("No engine could make out the words now (`voice.no_engine`)"),
      },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const form = c.req.valid("form");
      const user = c.get("user");
      if (!(await adapters.rateLimiter.consume(`voice:${user.id}`, SENDS_PER_PERSON)).allowed) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const file: unknown = form.file;
      if (!(file instanceof File)) throw new ValidationError("send the recording in the field file", "voice.bad_type");
      try {
        const words = await dictateVoice(voice(), user.id, orgId, channelId, {
          audio: new Uint8Array(await file.arrayBuffer()),
          contentType: file.type,
          durationMs: form.durationMs,
          language: form.language ?? null,
        });
        return c.json(words, 200);
      } catch (error) {
        if (error instanceof ValidationError) {
          if (error.code === "voice.limit") return apiError(c, 429, "voice_limit", error.message);
          if (error.code === "voice.unavailable") return apiError(c, 409, error.code, error.message);
          if (error.code === "voice.too_large") return apiError(c, 413, error.code, error.message);
          if (error.code === "voice.no_engine") return apiError(c, 503, error.code, error.message);
        }
        throw error;
      }
    },
  );

  endpoints.get(
    "/organizations/{orgId}/voice/allowed",
    {
      summary: "Whether this person may start recording now",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ allowed: z.boolean() })), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      const v = deps.extras?.voice;
      if (!v) {
        await requirePermission(deps.db, userId, orgId, "read");
        return c.json({ allowed: false }, 200);
      }
      const [perm, on, permitted] = await Promise.allSettled([
        requirePermission(deps.db, userId, orgId, "read"),
        voiceOn(v, orgId),
        voiceAllowed(v, userId, orgId),
      ]);
      if (perm.status === "rejected") throw perm.reason;
      if (on.status === "rejected") throw on.reason;
      if (permitted.status === "rejected") throw permitted.reason;
      const allowed = on.value && permitted.value;
      // The app asks just before recording: a server of one's own that loads its model on demand starts now.
      if (allowed) for (const engine of v.engines()) engine.warm?.(orgId);
      return c.json({ allowed }, 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/voice/{clipId}/audio",
    {
      summary: "A voice message's recording, for who can read its channel",
      request: { params: ClipParams },
      responses: {
        200: { description: "The audio" },
        206: { description: "Part of the audio" },
        302: { description: "A short-lived link to the audio" },
        304: { description: "Not modified" },
        410: errorResponse("Past its retention (`voice.expired`): the message stays, the audio is gone"),
        416: { description: "Range not satisfiable" },
        ...errors,
      },
    },
    async (c) => {
      const { orgId, clipId } = c.req.valid("param");
      const userId = c.get("user").id;
      const etag = `"voice-${clipId}"`;
      if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
        const v = voice();
        const [clip] = await deps.db
          .select({
            channelId: schema.voiceClips.channelId,
            status: schema.voiceClips.status,
            createdAt: schema.voiceClips.createdAt,
            audioDeletedAt: schema.voiceClips.audioDeletedAt,
          })
          .from(schema.voiceClips)
          .where(and(eq(schema.voiceClips.id, clipId), eq(schema.voiceClips.orgId, orgId)));
        if (!clip || clip.status === "dropped") throw new NotFoundError();
        await requireChannelAccess(deps.db, userId, orgId, clip.channelId);
        const expired =
          Boolean(clip.audioDeletedAt) ||
          (clip.status !== "pending" &&
            v.retentionDays > 0 &&
            clip.createdAt.getTime() + v.retentionDays * DAY_MS <= Date.now());
        if (expired) return apiError(c, 410, "voice.expired", "This recording is no longer kept");
        return new Response(null, {
          status: 304,
          headers: { etag, "cache-control": VOICE_CACHE_CONTROL, "x-content-type-options": "nosniff" },
        });
      }
      const audio = await voiceClipAudio(voice(), userId, orgId, clipId);
      if ("expired" in audio) return apiError(c, 410, "voice.expired", "This recording is no longer kept");
      if ("url" in audio) return c.redirect(audio.url, 302);
      return audioResponse(c, audio.body, audio.contentType, etag);
    },
  );

  return app;
}

const KeyView = z
  .object({
    provider: z.enum(SPEECH_KEY_PROVIDERS).nullable(),
    hint: z.string().nullable().openapi({ description: "The key's last 4 characters, or the server's address." }),
    state: z.enum(["off", "ok", "invalid"]).openapi({
      description: "`invalid`: a saved key that doesn't open on this server (another `DOUGBOT_SECRET`).",
    }),
    envProviders: z.array(z.enum(SPEECH_KEY_PROVIDERS)).openapi({ description: "Engines set in the environment." }),
  })
  .openapi("SpeechKey");

const SaveKey = z.object({
  provider: z.enum(SPEECH_KEY_PROVIDERS),
  apiKey: z.string().trim().min(8).max(512).optional().openapi({
    description: "The provider's key, tried with a second of silence before it is stored. Never returned.",
  }),
  baseUrl: z.url().max(512).optional().openapi({ description: "`local`: a server speaking the OpenAI format." }),
  model: z.string().trim().max(100).optional().openapi({ description: "`local`: the model it loads." }),
});

const notFound = "404 for everyone but the installation's pinned owner (ADR 0073), and on DougBot itself.";

/** Who turns voice into text on this server (ADR 0100): only its pinned owner, and never on DougBot's servers. */
export function speechKeyRoutes(deps: AppDeps) {
  const { db, config } = deps;
  const app = createAppRouter(deps);
  app.use("/speech-key", requireSession(deps.auth));

  const ownerOnly = async (userId: string): Promise<SpeechSettings> => {
    const speech = deps.extras?.speech;
    if (!speech || isAgentesCloud(config.PUBLIC_URL) || (await pinnedOwner(db)) !== userId) throw new NotFoundError();
    return speech;
  };
  const allowed = async (userId: string) =>
    (await deps.adapters.rateLimiter.consume(`speech-key:${userId}`, KEY_WRITES)).allowed;

  app.openapi(
    createRoute({
      method: "get",
      path: "/speech-key",
      tags: ["System"],
      summary: "The installation's speech provider",
      description: notFound,
      security,
      responses: { 200: json(KeyView), 401: errors[401], 404: errors[404] },
    }),
    async (c) => c.json(await (await ownerOnly(c.get("user").id)).view(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/speech-key",
      tags: ["System"],
      summary: "Pick a speech provider and add its key",
      description: `${notFound} A provider that refuses the key leaves nothing stored (422 \`speech_key_invalid\`).`,
      security,
      request: { body: body(SaveKey) },
      responses: {
        200: json(KeyView),
        ...errors,
        422: errorResponse("The key was refused, or the server can't be reached (`speech_key_invalid`)"),
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      const user = c.get("user");
      const speech = await ownerOnly(user.id);
      if (!(await allowed(user.id))) return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      try {
        return c.json(await speech.save(c.req.valid("json"), user.id), 200);
      } catch (error) {
        if (error instanceof ValidationError && error.code === "speech_key_invalid") {
          return apiError(c, 422, error.code, error.message);
        }
        throw error;
      }
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/speech-key",
      tags: ["System"],
      summary: "Remove the speech provider",
      description: `${notFound} Without an engine in the environment, the microphone goes from every workspace.`,
      security,
      responses: { 200: json(KeyView), 401: errors[401], 404: errors[404] },
    }),
    async (c) => c.json(await (await ownerOnly(c.get("user").id)).remove(), 200),
  );

  return app;
}
