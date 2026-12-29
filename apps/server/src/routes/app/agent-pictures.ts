import { createFfmpegAvatarGif, ZimMediaError } from "@dougbot/adapters";
import {
  type AgentPictureDeps,
  agentPictureStudio,
  clearAgentMoods,
  MOOD_UPLOAD_MAX_BYTES,
  PICTURE_MOODS,
  PORTRAIT_STYLES,
  pickAgentPortrait,
  setAgentMoodFile,
  startAgentMoods,
  startAgentPortrait,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { apiError, errorResponse } from "../../http/errors";
import {
  type AppDeps,
  errors,
  json,
  MULTIPART_SLACK_BYTES,
  OrgParams,
  objectBody,
  organizationRoutes,
  pathUuid,
  returns,
  scalar,
} from "./context";

/**
 * An agent's face made and animated (docs/adr/doug-0167-animated-agent-pictures.md): a portrait from words on Muse
 * Images 1.0 and the photo brought to life in each state, paid from the workspace's wallet. Whoever may change the agent's
 * look; the files are served with its photo (`…/agents/{agentId}/photo/{file}`).
 */
const tags = ["Agents"];

/** Pictures one person may start a minute: a few tries, never a loop. */
export const PICTURE_STARTS_PER_PERSON = { limit: 12, windowMs: 60_000 };

const Mood = z.enum(PICTURE_MOODS);
const Picture = z
  .object({
    id: scalar.text,
    kind: z.enum(["portrait", "mood"]),
    mood: Mood.nullable(),
    style: z.enum(PORTRAIT_STYLES).nullable(),
    credits: scalar.integer,
    status: z.enum(["running", "succeeded", "failed"]),
    error: scalar.nullableText,
    url: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("AgentPicture");
const Studio = z
  .object({
    available: scalar.boolean,
    portraitCredits: scalar.nullableInteger,
    mood: z.object({ credits: scalar.integer, seconds: scalar.number }).nullable(),
    upload: z.object({ moving: scalar.boolean, maxBytes: scalar.integer }),
    portraits: z.array(Picture),
    moods: z.object({ idle: Picture, working: Picture, waiting: Picture, sleeping: Picture }).partial(),
  })
  .openapi("AgentPictureStudio");
const AgentParams = OrgParams.extend({ agentId: pathUuid("agentId") });
const PictureParams = AgentParams.extend({
  pictureId: pathUuid("pictureId"),
});
const ClientId = z.string().min(8).max(64);
const MoodParams = AgentParams.extend({ mood: Mood.openapi({ param: { name: "mood", in: "path" } }) });

export function agentPictureRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);

  const avatarGif = createFfmpegAvatarGif();
  const pictures = (): AgentPictureDeps => ({
    db,
    zimMedia: adapters.zimMedia ?? null,
    blobs: adapters.platformBlobs,
    pubsub: adapters.pubsub,
    avatarGif,
    observeWallet: deps.extras?.wallet?.wallet.observe ?? null,
  });
  /** The wallet's refusal in the Mídia page's words: no credits, refused, or not answering. */
  const refused = (c: Context, error: unknown) => {
    if (!(error instanceof ZimMediaError)) throw error;
    if (error.status === 402) return apiError(c, 402, "media.no_credits", error.message);
    if (error.status >= 400 && error.status < 500 && error.status !== 401)
      return apiError(c, 400, "media.refused", error.message);
    deps.log?.warn("media service call failed", { status: error.status, error: error.message });
    return apiError(c, 502, "media.unavailable", "O serviço de mídia não está respondendo agora. Tente em instantes.");
  };
  const tooMany = async (c: Context, userId: string) => {
    const limit = await adapters.rateLimiter.consume(`agent-picture:${userId}`, PICTURE_STARTS_PER_PERSON);
    return limit.allowed ? null : apiError(c, 429, "rate_limited", "Muitas gerações de uma vez. Espere um minuto.");
  };

  workspace.get(
    "/agents/{agentId}/pictures",
    {
      summary:
        "The agent's picture studio: prices, portraits to pick from and its animated states (who edits its look)",
      params: AgentParams,
      responses: returns.ok(Studio),
    },
    async (c, { orgId, agentId }, userId) => c.json(await agentPictureStudio(pictures(), userId, orgId, agentId), 200),
  );

  workspace.post(
    "/agents/{agentId}/pictures/portrait",
    {
      summary:
        "Draw a portrait of the agent in a look, from its name and role, on Muse Images, paid from the wallet (who edits its look)",
      params: AgentParams,
      body: objectBody({
        style: z.enum(PORTRAIT_STYLES),
        details: z.string().trim().max(500).optional(),
        clientId: ClientId,
      }),
      responses: {
        200: json(Picture),
        402: errorResponse("Not enough credits (`media.no_credits`)"),
        429: errorResponse("Too many at once"),
        502: errorResponse("The media service didn't answer"),
        ...errors,
      },
    },
    async (c, { orgId, agentId }) => {
      const user = c.get("user");
      const limited = await tooMany(c, user.id);
      if (limited) return limited;
      try {
        const picture = await startAgentPortrait(
          pictures(),
          { userId: user.id, name: user.name },
          orgId,
          agentId,
          c.req.valid("json"),
        );
        deps.wakeWorkers?.();
        return c.json(picture, 200);
      } catch (error) {
        return refused(c, error);
      }
    },
  );

  workspace.post(
    "/agents/{agentId}/pictures/{pictureId}/use",
    {
      summary: "Make a finished portrait the agent's photo (who edits its look)",
      params: PictureParams,
      responses: returns.object({ photo: scalar.text }),
    },
    async (c, { orgId, agentId, pictureId }, userId) =>
      c.json(await pickAgentPortrait(pictures(), userId, orgId, agentId, pictureId), 200),
  );

  workspace.post(
    "/agents/{agentId}/pictures/moods",
    {
      summary:
        "Animate the agent's photo in each state asked, one clip each, paid from the wallet (who edits its look)",
      params: AgentParams,
      body: objectBody({ moods: z.array(Mood).min(1).max(PICTURE_MOODS.length), clientId: ClientId }),
      responses: {
        200: json(z.object({ started: z.array(Picture) })),
        402: errorResponse("Not enough credits (`media.no_credits`)"),
        429: errorResponse("Too many at once"),
        502: errorResponse("The media service didn't answer"),
        ...errors,
      },
    },
    async (c, { orgId, agentId }) => {
      const user = c.get("user");
      const limited = await tooMany(c, user.id);
      if (limited) return limited;
      try {
        const started = await startAgentMoods(
          pictures(),
          { userId: user.id, name: user.name },
          orgId,
          agentId,
          c.req.valid("json"),
        );
        deps.wakeWorkers?.();
        return c.json({ started }, 200);
      } catch (error) {
        return refused(c, error);
      }
    },
  );

  const fileTooLarge = (c: Context) => apiError(c, 413, "agent_picture.too_large", "The file can be up to 20 MB");
  app.use("/organizations/:orgId/agents/:agentId/pictures/moods/:mood", async (c, next) =>
    c.req.method === "PUT"
      ? bodyLimit({ maxSize: MOOD_UPLOAD_MAX_BYTES + MULTIPART_SLACK_BYTES, onError: fileTooLarge })(c, next)
      : next(),
  );
  workspace.put(
    "/agents/{agentId}/pictures/moods/{mood}",
    {
      summary:
        "The person's own picture, GIF or short video for one state, made small on the server (who edits its look)",
      params: MoodParams,
      body: {
        required: true,
        content: {
          "multipart/form-data": {
            schema: z.object({ file: z.any().openapi({ type: "string", format: "binary" }) }),
          },
        },
      },
      responses: {
        200: json(Picture),
        413: errorResponse("The file is too large"),
        429: errorResponse("Too many"),
        ...errors,
      },
    },
    async (c, { orgId, agentId, mood }) => {
      const user = c.get("user");
      const limited = await tooMany(c, user.id);
      if (limited) return limited;
      const file: unknown = c.req.valid("form").file;
      if (!(file instanceof File)) return apiError(c, 400, "validation_error", "Send the file as `file`");
      if (file.size > MOOD_UPLOAD_MAX_BYTES) return fileTooLarge(c);
      const bytes = new Uint8Array(await file.arrayBuffer());
      return c.json(await setAgentMoodFile(pictures(), user.id, orgId, agentId, mood, bytes), 200);
    },
  );

  workspace.delete(
    "/agents/{agentId}/pictures/moods",
    {
      summary: "Back to the still photo in every state (who edits its look)",
      params: AgentParams,
      responses: { 204: { description: "Done" }, ...errors },
    },
    async (c, { orgId, agentId }, userId) => {
      await clearAgentMoods(pictures(), userId, orgId, agentId);
      return c.body(null, 204);
    },
  );

  return app;
}
