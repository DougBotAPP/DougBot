import { and, eq, gte, isNotNull, isNull, schema, sql } from "@dougbot/db";
import { isLiveKind } from "@dougbot/live";
import { cachesEnabled, hasOrgResource } from "./cache";
import { agentDesktopUseStatus, desktopUseUnavailableText } from "./desktop/status";
import {
  activeCallsForAgent,
  LIVE_VOICE_MAX_SECONDS,
  type LiveVoiceDeps,
  setLiveCallScreen,
  setLiveCallStage,
} from "./live-voice";
import type { MachineCaller } from "./machine-hub";
import { onceInListing } from "./tools/listing-memo";
import type { ToolContext, ToolDefinition, ToolSource } from "./tools/types";

const { liveVoiceRooms, liveVoiceSessions } = schema;
const PERSON_GONE_MS = 60_000;

/**
 * Narrow existence check for whether an agent is currently in an active voice call (live room with a present
 * participant or open 1:1 agent session), avoiding full-row JSONB scans on every tool listing.
 */
async function hasActiveCallForAgent(deps: LiveVoiceDeps, orgId: string, agentId: string): Promise<boolean> {
  const canCache = cachesEnabled() && !("rollback" in deps.db);
  const [hasRooms, hasSessions] = canCache
    ? await Promise.all([
        hasOrgResource(orgId, "liveVoiceRooms", async () => {
          const [row] = await deps.db
            .select({ id: liveVoiceRooms.id })
            .from(liveVoiceRooms)
            .where(eq(liveVoiceRooms.orgId, orgId))
            .limit(1);
          return Boolean(row);
        }),
        hasOrgResource(orgId, "liveVoiceSessions", async () => {
          const [row] = await deps.db
            .select({ id: liveVoiceSessions.id })
            .from(liveVoiceSessions)
            .where(eq(liveVoiceSessions.orgId, orgId))
            .limit(1);
          return Boolean(row);
        }),
      ])
    : [true, true];
  if (!hasRooms && !hasSessions) return false;
  const at = deps.now?.() ?? new Date();
  const personCutoff = new Date(at.getTime() - PERSON_GONE_MS);
  const sessionCutoff = new Date(at.getTime() - (LIVE_VOICE_MAX_SECONDS.agent + 60) * 1000);
  const [roomHit, sessionHit] = await Promise.all([
    !hasRooms
      ? Promise.resolve(false)
      : deps.db
          .select({ id: liveVoiceRooms.id })
          .from(liveVoiceRooms)
          .where(
            and(
              eq(liveVoiceRooms.orgId, orgId),
              eq(liveVoiceRooms.status, "live"),
              sql`${liveVoiceRooms.agentIds} ? ${agentId}`,
              sql`exists (select 1 from jsonb_array_elements(${liveVoiceRooms.people}) as p where nullif(p->>'leftAt', '') is null and (p->>'seenAt')::timestamptz > ${personCutoff.toISOString()}::timestamptz)`,
            ),
          )
          .limit(1)
          .then((rows) => rows.length > 0),
    !hasSessions
      ? Promise.resolve(false)
      : deps.db
          .select({ id: liveVoiceSessions.id })
          .from(liveVoiceSessions)
          .where(
            and(
              eq(liveVoiceSessions.orgId, orgId),
              eq(liveVoiceSessions.kind, "agent"),
              eq(liveVoiceSessions.agentId, agentId),
              isNull(liveVoiceSessions.endedAt),
              gte(liveVoiceSessions.startedAt, sessionCutoff),
              isNotNull(liveVoiceSessions.userId),
              isNotNull(liveVoiceSessions.channelId),
            ),
          )
          .limit(1)
          .then((rows) => rows.length > 0),
  ]);
  return roomHit || sessionHit;
}

export const SHARE_CALL_SCREEN_TOOL = "share_call_screen";
export const SHOW_CALL_FILE_TOOL = "show_call_file";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LiveCallStageToolDeps {
  liveVoice: LiveVoiceDeps | (() => LiveVoiceDeps | null);
  /** Connected computers (ADR 0025): when present, verifies the agent has an available desktop before sharing. */
  hub?: MachineCaller;
}

/**
 * Call stage tools (`share_call_screen`, `show_call_file`): offered only while the agent is in an active voice call
 * (room or 1:1 DM call), so they add zero prompt tokens outside calls.
 */
export function createLiveCallStageToolSource(deps: LiveCallStageToolDeps): ToolSource {
  const voiceDeps = () => (typeof deps.liveVoice === "function" ? deps.liveVoice() : deps.liveVoice);
  const shareCallScreen: ToolDefinition = {
    name: SHARE_CALL_SCREEN_TOOL,
    scope: "",
    description:
      "Turn your computer screen sharing on or off in the active voice call so participants can watch you work live (watch-only). Turn it on when asked to share your screen or show something in your browser or desktop; turn it off when asked to stop sharing.",
    inputSchema: {
      type: "object",
      properties: {
        on: {
          type: "boolean",
          description: "True to start sharing your computer screen in the active call; false to stop sharing.",
        },
      },
      required: ["on"],
      additionalProperties: false,
    },
    execute: async (input, ctx: ToolContext) => {
      if (typeof input.on !== "boolean") {
        return { content: "`on` must be true or false.", isError: true };
      }
      const lv = voiceDeps();
      if (!lv) return { content: "Live voice is not available on this server.", isError: true };
      const on = input.on;
      const calls = await activeCallsForAgent(lv, ctx.orgId, ctx.agentId);
      if (!calls.length) {
        return { content: "You are not currently in an active voice call.", isError: true };
      }
      if (on && deps.hub) {
        const status = await agentDesktopUseStatus(ctx.db, deps.hub, ctx.orgId, ctx.agentId);
        if (!status.available) {
          return { content: desktopUseUnavailableText(status), isError: true };
        }
      }
      const { updated } = await setLiveCallScreen(lv, {
        orgId: ctx.orgId,
        agentId: ctx.agentId,
        on,
        source: "agent",
      });
      if (updated === 0) {
        return {
          content: on
            ? "Your computer screen is already shared in the active call."
            : "Your computer screen is already off in the active call.",
        };
      }
      return {
        content: on
          ? "Your computer screen is now shared live in the call (watch-only for participants who can view your computer)."
          : "Stopped sharing your computer screen in the call.",
      };
    },
  };

  const showCallFile: ToolDefinition = {
    name: SHOW_CALL_FILE_TOOL,
    scope: "",
    description:
      "Show an existing live file (spreadsheet, document, slides or canvas) on the active call's stage so participants follow along read-only, or pass null to clear the stage.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: ["string", "null"],
          description: "UUID of the live file (artifact id) to show on the call's stage, or null to clear the stage.",
        },
      },
      required: ["file_id"],
      additionalProperties: false,
    },
    execute: async (input, ctx: ToolContext) => {
      const lv = voiceDeps();
      if (!lv) return { content: "Live voice is not available on this server.", isError: true };
      const calls = await activeCallsForAgent(lv, ctx.orgId, ctx.agentId);
      if (!calls.length) {
        return { content: "You are not currently in an active voice call.", isError: true };
      }
      const raw = input.file_id;
      if (raw === null || raw === "") {
        await setLiveCallStage(lv, { orgId: ctx.orgId, agentId: ctx.agentId, work: null });
        return { content: "Cleared the live file from the call's stage." };
      }
      if (typeof raw !== "string" || !UUID_RE.test(raw.trim())) {
        return { content: "`file_id` must be a valid file UUID or null.", isError: true };
      }
      const fileId = raw.trim();
      const [file] = await ctx.db
        .select({ id: schema.artifacts.id, title: schema.artifacts.title, kind: schema.artifacts.kind })
        .from(schema.artifacts)
        .where(
          and(
            eq(schema.artifacts.id, fileId),
            eq(schema.artifacts.orgId, ctx.orgId),
            isNull(schema.artifacts.deletedAt),
          ),
        )
        .limit(1);
      if (!file) {
        return { content: "That file was not found in this workspace.", isError: true };
      }
      if (!isLiveKind(file.kind)) {
        return {
          content: `"${file.title}" is a ${file.kind} file, not a live file (spreadsheet, document, slides or canvas). Use ${SHARE_CALL_SCREEN_TOOL} to show non-live content on your screen instead.`,
          isError: true,
        };
      }
      await setLiveCallStage(lv, {
        orgId: ctx.orgId,
        agentId: ctx.agentId,
        work: { fileId: file.id, kind: file.kind },
      });
      return {
        content: `Now showing "${file.title}" (${file.kind}) live on the call's stage.`,
      };
    },
  };

  return {
    name: "live-call-stage",
    async tools(ctx: ToolContext) {
      const lv = voiceDeps();
      if (!lv) return [];
      const active = await onceInListing(`live-call-active:${ctx.orgId}:${ctx.agentId}`, () =>
        hasActiveCallForAgent(lv, ctx.orgId, ctx.agentId),
      );
      if (!active) return [];
      return [shareCallScreen, showCallFile];
    },
  };
}
