import { type RateLimiter, VOICE_OUT_MAX_CHARS, type VoiceOut } from "@dougbot/adapters";
import { inArray, schema } from "@dougbot/db";
import type * as Central from "@dougbot/ui/doug-central";
import type { DougCentralBriefing, DougCentralChapter } from "@dougbot/ui/doug-central";
import { sha256 } from "./crypto";
import {
  DOUG_CENTRAL_TIMEOUT_MS,
  type DougCentralDecision,
  type DougCentralDeps,
  type DougCentralOnly,
  type DougCentralWorkspace,
  dougCentralLang,
  dougCentralMemberships,
  getDougCentralOverview,
  withinTime,
} from "./doug-central";
import { NotFoundError, TooManyError } from "./errors";
import { cutText } from "./format";
import { can } from "./organizations";
import type { CardLang } from "./sector-cards/words";
import { readRefusal, workspaceStatus } from "./standing";
import { type TaskStatus, taskManager } from "./task-manager";

/**
 * In progress, done, and the narrated round of Doug Central (docs/adr/doug-0212-doug-central.md §3, §7): what each
 * workspace's agents are on and finished, as its task manager shows this person (ADR 0128), and one chapter per
 * workspace that the apps read out with the server's voice when it has one, or show as text.
 */

type CentralStatus = TaskStatus | "done" | "failed" | "canceled";
export type DougCentralTask = Central.DougCentralTask<CentralStatus>;
export type DougCentralWorkspaceActivity = Central.DougCentralWorkspaceActivity<CentralStatus>;
export type DougCentralActivity = Central.DougCentralActivity<CentralStatus>;
export type { DougCentralBriefing, DougCentralChapter } from "@dougbot/ui/doug-central";

/** Tasks shown per workspace and list. */
export const ACTIVITY_PER_WORKSPACE = 20;
const DAY_MS = 24 * 3600_000;

/** Every workspace's work as its task manager shows this person; a suspended one isn't read. */
export async function getDougCentralActivity(
  deps: DougCentralDeps,
  userId: string,
  options: DougCentralOnly = {},
): Promise<DougCentralActivity> {
  const { db } = deps;
  const now = deps.now?.() ?? new Date();
  const all = await dougCentralMemberships(deps, userId);
  const memberships = options.only ? all.filter((m) => m.orgId === options.only) : all;
  const timeoutMs = deps.timeoutMs ?? DOUG_CENTRAL_TIMEOUT_MS;
  const read = await Promise.all(
    memberships.map(async (m) => {
      const standing = workspaceStatus(m.standing);
      if (readRefusal(m.standing) || !can(m, "read")) return { orgId: m.orgId, standing, view: null, ok: true };
      try {
        const view = await withinTime(
          taskManager(db, userId, m.orgId, { now, since: new Date(now.getTime() - DAY_MS) }),
          timeoutMs,
        );
        return { orgId: m.orgId, standing, view, ok: true };
      } catch {
        return { orgId: m.orgId, standing, view: null, ok: false };
      }
    }),
  );
  const agentIds = [
    ...new Set(
      read.flatMap((r) => [
        ...(r.view?.tasks ?? []).map((t) => t.agentId),
        ...(r.view?.ended ?? []).map((t) => t.agentId),
      ]),
    ),
  ];
  const names = new Map(
    agentIds.length
      ? (
          await db
            .select({ id: schema.agents.id, name: schema.agents.name })
            .from(schema.agents)
            .where(inArray(schema.agents.id, agentIds))
        ).map((a) => [a.id, a.name])
      : [],
  );
  const agentOf = (id: string) => (names.has(id) ? { id, name: names.get(id) ?? "" } : null);
  return {
    workspaces: read.map((r) => ({
      orgId: r.orgId,
      standing: r.standing,
      state: r.ok ? "ok" : "unavailable",
      inProgress: (r.view?.tasks ?? []).slice(0, ACTIVITY_PER_WORKSPACE).map((t) => ({
        runId: t.runId,
        orgId: r.orgId,
        agent: agentOf(t.agentId),
        label: t.label,
        status: t.status,
        routine: t.routine?.name ?? null,
        background: t.background,
        betweenAgents: t.betweenAgents,
        channelId: t.channelId,
        threadId: t.threadId,
        at: t.startedAt ?? t.createdAt,
        tool: t.now?.tool ?? null,
      })),
      done: (r.view?.ended ?? []).slice(0, ACTIVITY_PER_WORKSPACE).map((t) => ({
        runId: t.runId,
        orgId: r.orgId,
        agent: agentOf(t.agentId),
        label: t.label,
        status: t.status,
        routine: t.routine?.name ?? null,
        background: t.background,
        betweenAgents: t.betweenAgents,
        channelId: t.channelId,
        threadId: t.threadId,
        at: t.finishedAt,
        tool: null,
      })),
      hidden: r.view?.hidden.total ?? 0,
    })),
    generatedAt: now.toISOString(),
  };
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

const WORDS = {
  pt: {
    suspended: (name: string) => `${name}: este workspace está suspenso.`,
    deleting: (name: string) => `${name}: este workspace está sendo excluído.`,
    hold: (name: string) => `${name}: este workspace está pausado, e os agentes não trabalham agora.`,
    unavailable: (name: string) => `${name}: não consegui ler este workspace agora.`,
    noDecisions: "Nenhuma decisão espera por você.",
    oneDecision: (top: string) => `Uma decisão espera por você: ${top}.`,
    decisions: (n: number, top: string) => `${n} decisões esperam por você. A mais urgente: ${top}.`,
    work: (going: number, done: number) =>
      `${going === 0 ? "Nada em andamento" : `${going} ${plural(going, "tarefa em andamento", "tarefas em andamento")}`}, e ${done} ${plural(done, "concluída", "concluídas")} nas últimas 24 horas.`,
    said: (text: string) => `O Doug disse por último: ${text}`,
  },
  en: {
    suspended: (name: string) => `${name}: this workspace is suspended.`,
    deleting: (name: string) => `${name}: this workspace is being deleted.`,
    hold: (name: string) => `${name}: this workspace is paused, and its agents aren't working now.`,
    unavailable: (name: string) => `${name}: I couldn't read this workspace right now.`,
    noDecisions: "No decision is waiting on you.",
    oneDecision: (top: string) => `One decision is waiting on you: ${top}.`,
    decisions: (n: number, top: string) => `${n} decisions are waiting on you. The most urgent: ${top}.`,
    work: (going: number, done: number) =>
      `${going === 0 ? "Nothing in progress" : `${going} ${plural(going, "task in progress", "tasks in progress")}`}, and ${done} done in the last 24 hours.`,
    said: (text: string) => `The Doug's last words: ${text}`,
  },
} as const;

const LAST_SAID_CHARS = 300;

/** One workspace's chapter, in plain sentences a voice can read (no ids, no links), at most `VOICE_OUT_MAX_CHARS`. */
export function chapterText(
  lang: CardLang,
  w: Pick<DougCentralWorkspace, "name" | "standing" | "state" | "lastMessage">,
  facts: { decisions: number; inProgress: number; done: number; top: DougCentralDecision | null },
): string {
  const words = WORDS[lang];
  const last =
    w.lastMessage?.fromDoug && w.lastMessage.text ? words.said(cutText(w.lastMessage.text, LAST_SAID_CHARS)) : "";
  const chapters = {
    suspended: () => [words.suspended(w.name)],
    deleting: () => [words.deleting(w.name)],
    hold: () => [words.hold(w.name), last],
    active: () =>
      w.state === "unavailable"
        ? [words.unavailable(w.name)]
        : [
            `${w.name}.`,
            facts.decisions === 0
              ? words.noDecisions
              : facts.decisions === 1
                ? words.oneDecision(facts.top?.title ?? "")
                : words.decisions(facts.decisions, facts.top?.title ?? ""),
            words.work(facts.inProgress, facts.done),
            last,
          ],
  };
  const parts = chapters[w.standing]();
  return cutText(parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim(), VOICE_OUT_MAX_CHARS);
}

export interface DougCentralBriefingDeps extends DougCentralDeps {
  /** The server's voice (`VoiceOut`); null or absent: chapters are text only. */
  voice?: VoiceOut | null;
}

/** The round (§7): one chapter per workspace, in the person's order, each read with their own permissions there. */
export async function getDougCentralBriefing(
  deps: DougCentralBriefingDeps,
  userId: string,
  options: DougCentralOnly = {},
): Promise<DougCentralBriefing> {
  const [overview, activity, lang] = await Promise.all([
    getDougCentralOverview(deps, userId, options),
    getDougCentralActivity(deps, userId, options),
    dougCentralLang(deps.db, userId),
  ]);
  const activityOf = new Map(activity.workspaces.map((a) => [a.orgId, a]));
  const chapters = await Promise.all(
    overview.workspaces.map(async (w) => {
      const a = activityOf.get(w.orgId);
      const mine = overview.decisions.filter((d) => d.orgId === w.orgId);
      const facts = {
        decisions: w.decisions,
        inProgress: a?.inProgress.length ?? 0,
        done: (a?.done ?? []).filter((t) => t.status === "done").length,
        unread: w.unread,
      };
      const state = w.state === "unavailable" || a?.state === "unavailable" ? "unavailable" : "ok";
      const speaks = deps.voice
        ? await (deps.voice.availableFor?.(w.orgId) ?? Promise.resolve(true)).catch(() => false)
        : false;
      return {
        orgId: w.orgId,
        name: w.name,
        color: w.color,
        standing: w.standing,
        state,
        facts,
        text: chapterText(lang, { ...w, state }, { ...facts, top: mine[0] ?? null }),
        audio: speaks,
      } satisfies DougCentralChapter;
    }),
  );
  return {
    lang,
    chapters,
    audioAvailable: chapters.some((c) => c.audio),
    generatedAt: overview.generatedAt,
  };
}

/** Audio the server already made, kept a while so playing a chapter again costs nothing. */
export interface BriefingAudioCache {
  get(key: string): { bytes: Uint8Array; mimeType: string } | undefined;
  set(key: string, value: { bytes: Uint8Array; mimeType: string }): void;
}

/** At most `max` recordings for `ttlMs` each, the oldest dropped first (in this process's memory). */
export function createBriefingAudioCache(
  options: { max?: number; ttlMs?: number; now?: () => number } = {},
): BriefingAudioCache {
  const max = options.max ?? 24;
  const ttlMs = options.ttlMs ?? 15 * 60_000;
  const now = options.now ?? Date.now;
  const kept = new Map<string, { value: { bytes: Uint8Array; mimeType: string }; until: number }>();
  return {
    get(key) {
      const hit = kept.get(key);
      if (!hit) return undefined;
      if (hit.until <= now()) {
        kept.delete(key);
        return undefined;
      }
      return hit.value;
    },
    set(key, value) {
      kept.delete(key);
      kept.set(key, { value, until: now() + ttlMs });
      while (kept.size > max) {
        const oldest = kept.keys().next().value;
        if (oldest === undefined) break;
        kept.delete(oldest);
      }
    },
  };
}

/** Recordings one person may have made per hour (cached ones are free). */
export const BRIEFING_AUDIO_PER_HOUR = 40;

/**
 * One chapter as speech, in the server's default voice, paid as that workspace's voice is (a voice through Doug
 * Wallet charges that workspace's wallet, docs/adr/doug-0135-doug-wallet.md §8.6). `doug_central.audio_unavailable`
 * when the server has no voice for it: the apps show the chapter's text.
 */
export async function dougCentralChapterAudio(
  deps: DougCentralBriefingDeps & { cache?: BriefingAudioCache; rateLimiter?: RateLimiter },
  userId: string,
  orgId: string,
): Promise<{ bytes: Uint8Array; mimeType: string; text: string }> {
  const briefing = await getDougCentralBriefing(deps, userId, { only: orgId });
  const chapter = briefing.chapters[0];
  if (!chapter) throw new NotFoundError("That workspace isn't one of yours", "doug_central.not_member");
  if (!deps.voice || !chapter.audio)
    throw new NotFoundError("There is no voice here for the round", "doug_central.audio_unavailable");
  const voice = await deps.voice.defaultVoice("male");
  const key = sha256(`${userId}|${orgId}|${voice}|${chapter.text}`);
  const cached = deps.cache?.get(key);
  if (cached) return { ...cached, text: chapter.text };
  if (deps.rateLimiter) {
    const take = await deps.rateLimiter.consume(`doug-central-audio:${userId}`, {
      limit: BRIEFING_AUDIO_PER_HOUR,
      windowMs: 3600_000,
    });
    if (!take.allowed)
      throw new TooManyError("Too many recordings for now. Read the round instead.", "doug_central.audio_rate_limited");
  }
  const spoken = await deps.voice.speak({ voice, text: chapter.text, orgId });
  deps.cache?.set(key, spoken);
  return { ...spoken, text: chapter.text };
}
