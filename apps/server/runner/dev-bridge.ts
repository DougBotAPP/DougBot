import path from "node:path";
import {
  DEV_BRIDGE_LIMITS,
  type DevBridgeActionReply,
  type DevBridgeInspectReply,
  type DevBridgeReadReply,
  type DevBridgeRequest,
  type DevBridgeSession,
  type DevBridgeSessionState,
  type DevBridgeStatusReply,
  type DevBridgeT3Project,
  type DevBridgeToolStatus,
  isDevBridgeOrcaAgent,
  type MachineReplies,
  type T3CodeAccountRef,
} from "@dougbot/adapters/machine-protocol";
import { redactCommon } from "@dougbot/adapters/redact";
import { RunnerError } from "./errors";
import { missionFolder } from "./mission-git";
import { OrcaBridge, scrubOrcaText } from "./orca";
import type { T3CodeManager, T3RequestContext } from "./t3-code";

/**
 * `dev.bridge` (protocol 89, docs/adr/doug-0218-orca-t3-dev-bridge.md): runner-side bridge between Orca CLI and
 * headless T3 Code MCP, strictly contained to the mission's canonical worktree folder.
 */

export interface DevBridgeContext {
  folder: string;
  agentId: string;
  t3Code?: T3CodeManager | null;
  orca?: OrcaBridge | null;
  t3Grants?: T3RequestContext["grants"];
  signal?: AbortSignal;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function normPath(p: string): string {
  const cleaned = path.resolve(p);
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function mapT3State(raw: unknown): DevBridgeSessionState {
  const s = typeof raw === "string" ? raw.toLowerCase() : "";
  if (s === "working" || s === "running" || s === "starting" || s === "active" || s === "in_progress") {
    return "working";
  }
  if (s === "waiting" || s === "pending_approval" || s === "pending_question" || s === "blocked") return "waiting";
  if (s === "idle" || s === "ready" || s === "paused" || s === "result_available") return "idle";
  if (s === "done" || s === "completed" || s === "archived") return "done";
  if (s === "failed" || s === "error" || s === "interrupted" || s === "cancelled" || s === "canceled") return "failed";
  return "unknown";
}

function t3CtxOf(ctx: DevBridgeContext): T3RequestContext {
  return {
    agentId: ctx.agentId,
    workspaceReal: ctx.folder,
    ...(ctx.t3Grants ? { grants: ctx.t3Grants } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
}

function extractItems(data: unknown, keys: readonly string[]): Record<string, unknown>[] {
  if (Array.isArray(data)) return data.map(asObj).filter((x): x is Record<string, unknown> => x !== null);
  const obj = asObj(data);
  if (!obj) return [];
  for (const k of keys) {
    const val = obj[k];
    if (Array.isArray(val)) return val.map(asObj).filter((x): x is Record<string, unknown> => x !== null);
  }
  return [];
}

function t3ProjectMatches(proj: Record<string, unknown>, candidates: readonly string[]): boolean {
  const root =
    asStr(proj.workspaceRoot) ?? asStr(proj.rootPath) ?? asStr(proj.path) ?? asStr(asObj(proj.workspace)?.root);
  if (!root) return false;
  const n = normPath(root);
  return candidates.some((c) => normPath(c) === n);
}

function t3ThreadMatches(thread: Record<string, unknown>, canonicalWorktree: string, projectId?: string): boolean {
  const wt =
    asStr(thread.worktreePath) ??
    asStr(thread.cwd) ??
    asStr(asObj(thread.worktree)?.path) ??
    asStr(asObj(thread.workspace)?.worktreePath) ??
    asStr(asObj(thread.workspace)?.path);
  if (wt) return normPath(wt) === canonicalWorktree;
  // Fall back to project match ONLY when the project itself is pinned to the canonical worktree path.
  const pid = asStr(thread.projectId);
  return Boolean(projectId && pid && pid === projectId);
}

function parseT3Session(raw: Record<string, unknown>, redactPaths: readonly string[]): DevBridgeSession | null {
  const id = asStr(raw.id) ?? asStr(raw.threadId);
  if (!id || id.length > DEV_BRIDGE_LIMITS.id) return null;
  const state = mapT3State(raw.workState ?? raw.status ?? raw.state);
  const title = scrubOrcaText(asStr(raw.title) ?? asStr(raw.name) ?? "T3 thread", redactPaths).slice(
    0,
    DEV_BRIDGE_LIMITS.title,
  );
  const model = asStr(raw.model) ?? asStr(asObj(raw.modelSelection)?.model);
  const summary = asStr(raw.latestSummary) ?? asStr(raw.summary);
  const rawPendingReqObj = asObj(raw.pendingRequest);
  const pendingReqKind = asStr(rawPendingReqObj?.kind) ?? asStr(rawPendingReqObj?.type);
  const pendingReqStatus = asStr(rawPendingReqObj?.status);
  const pendingReqObj =
    rawPendingReqObj &&
    (pendingReqKind === undefined || pendingReqKind === "user_input") &&
    (pendingReqStatus === undefined || pendingReqStatus === "pending")
      ? rawPendingReqObj
      : null;
  const pendingRuntimeReq = Array.isArray(raw.runtimeRequests)
    ? raw.runtimeRequests.map(asObj).find((r) => r && r.kind === "user_input" && r.status === "pending" && asStr(r.id))
    : undefined;
  const pendingRequestId =
    asStr(raw.pendingRequestId) ??
    asStr(pendingReqObj?.id) ??
    asStr(pendingReqObj?.requestId) ??
    asStr(pendingRuntimeReq?.id);
  const parentThreadId = asStr(raw.parentThreadId) ?? asStr(raw.parentId) ?? asStr(asObj(raw.parent)?.id) ?? undefined;
  const pendingQuestion =
    raw.hasPendingQuestion === true || Boolean(pendingRequestId)
      ? scrubOrcaText(
          asStr(raw.pendingQuestion) ?? asStr(pendingReqObj?.question) ?? "Waiting for input",
          redactPaths,
        ).slice(0, 300)
      : undefined;
  return {
    id,
    tool: "t3",
    kind: "thread",
    title,
    state: pendingQuestion && state === "idle" ? "waiting" : state,
    ...(model ? { model: model.slice(0, 120) } : {}),
    ...(asStr(raw.updatedAt) ? { updatedAt: asStr(raw.updatedAt) } : {}),
    ...(summary ? { summary: scrubOrcaText(summary, redactPaths).slice(0, DEV_BRIDGE_LIMITS.summary) } : {}),
    ...(pendingQuestion ? { pendingQuestion } : {}),
    ...(pendingRequestId && pendingRequestId.length <= DEV_BRIDGE_LIMITS.id ? { pendingRequestId } : {}),
    ...(parentThreadId && parentThreadId.length <= DEV_BRIDGE_LIMITS.id ? { parentThreadId } : {}),
    canSend: true,
    canStop: state === "working" || state === "waiting",
  };
}

async function resolveFolderPair(
  ctx: DevBridgeContext,
  worktreeReq: string,
  repoReq?: string,
): Promise<{ worktree: string; repo: string }> {
  const worktree = await missionFolder(ctx.folder, worktreeReq);
  let repo = worktree;
  if (repoReq && repoReq !== worktreeReq) {
    try {
      repo = await missionFolder(ctx.folder, repoReq);
    } catch {
      // Fall back to the verified worktree when the parent repo folder isn't separate or isn't present.
      repo = worktree;
    }
  }
  return { worktree, repo };
}

/** Passive T3 status (zero install, zero start, zero restart). */
async function peekT3Status(ctx: DevBridgeContext, accounts?: T3CodeAccountRef[]): Promise<DevBridgeToolStatus> {
  if (!ctx.t3Code) {
    return { state: "not_installed", why: "T3 Code bridge is not enabled on this runner" };
  }
  const p = await ctx.t3Code.peek(t3CtxOf(ctx), accounts ? { accounts } : undefined);
  if (!p.installed) {
    return {
      state: "not_installed",
      running: false,
      syncedCount: p.syncedCount,
      why: "T3 Code CLI will be installed on first launch",
    };
  }
  return {
    state: "ready",
    running: p.running,
    syncedCount: p.syncedCount,
    ...(p.version ? { version: p.version } : {}),
  };
}

/** Passive T3 inspection for one mission folder: reads threads ONLY if `t3 serve` is already running. */
async function inspectT3Folder(
  ctx: DevBridgeContext,
  worktree: string,
  repo: string,
  accounts?: T3CodeAccountRef[],
): Promise<{ status: DevBridgeToolStatus; project: DevBridgeT3Project; sessions: DevBridgeSession[] }> {
  const status = await peekT3Status(ctx, accounts);
  if (!ctx.t3Code || status.state !== "ready" || !status.running) {
    return { status, project: { linked: false }, sessions: [] };
  }
  const t3Ctx = t3CtxOf(ctx);
  const candidates = worktree === repo ? [worktree] : [worktree, repo];
  const canonicalWorktree = normPath(worktree);

  const projReply = await ctx.t3Code
    .callIfRunning(t3Ctx, { tool: "t3_project_list", arguments: {}, accounts })
    .catch(() => null);
  let matchedProject: { id: string; name?: string; pinnedToWorktree: boolean } | undefined;
  if (projReply?.ok) {
    const projects = extractItems(projReply.data, ["projects", "items"]);
    // Prefer exact worktree project, else repo project.
    const exactWt = projects.find((p) => t3ProjectMatches(p, [worktree]));
    const exactRepo = exactWt ?? projects.find((p) => t3ProjectMatches(p, candidates));
    if (exactRepo) {
      const id = asStr(exactRepo.id) ?? asStr(exactRepo.projectId);
      if (id) {
        matchedProject = {
          id,
          name: asStr(exactRepo.name) ?? path.basename(repo),
          pinnedToWorktree: Boolean(exactWt),
        };
      }
    }
  }

  const threadArgs = matchedProject
    ? { projectId: matchedProject.id, limit: DEV_BRIDGE_LIMITS.sessions }
    : { limit: DEV_BRIDGE_LIMITS.sessions };
  const threadsReply = await ctx.t3Code
    .callIfRunning(t3Ctx, { tool: "t3_thread_list", arguments: threadArgs, accounts })
    .catch(() => null);

  const sessions: DevBridgeSession[] = [];
  if (threadsReply?.ok) {
    const rawThreads = extractItems(threadsReply.data, ["threads", "items"]);
    for (const raw of rawThreads) {
      if (!t3ThreadMatches(raw, canonicalWorktree, matchedProject?.pinnedToWorktree ? matchedProject.id : undefined)) {
        continue;
      }
      const parsed = parseT3Session(raw, candidates);
      if (parsed) sessions.push(parsed);
      if (sessions.length >= DEV_BRIDGE_LIMITS.sessions) break;
    }
  }

  return {
    status,
    project: matchedProject
      ? { linked: true, id: matchedProject.id, ...(matchedProject.name ? { name: matchedProject.name } : {}) }
      : { linked: false },
    sessions,
  };
}

async function doInspect(
  ctx: DevBridgeContext,
  worktree: string,
  repo: string,
  accounts?: T3CodeAccountRef[],
): Promise<DevBridgeInspectReply> {
  const orca = ctx.orca ?? new OrcaBridge();
  const [orcaRes, t3Res] = await Promise.all([
    orca.inspect(worktree, ctx.signal),
    inspectT3Folder(ctx, worktree, repo, accounts),
  ]);
  const sessions = [...t3Res.sessions, ...orcaRes.sessions].slice(0, DEV_BRIDGE_LIMITS.sessions);
  return {
    orca: orcaRes.status,
    t3: t3Res.status,
    worktree: orcaRes.worktree,
    project: t3Res.project,
    sessions,
    ...(orcaRes.agents.length > 0 ? { orcaAgents: orcaRes.agents } : {}),
  };
}

/** Ensures a T3 Code project exists for `repo` (reusing an existing canonical-path match; never creates directories). */
async function ensureT3ProjectForFolder(
  ctx: DevBridgeContext,
  repo: string,
  worktree: string,
  accounts?: T3CodeAccountRef[],
): Promise<string> {
  if (!ctx.t3Code) throw new RunnerError("unsupported", "T3 Code orchestration is not available on this runner");
  const t3Ctx = t3CtxOf(ctx);
  const candidates = worktree === repo ? [worktree] : [repo, worktree];
  const listed = await ctx.t3Code.call(t3Ctx, { tool: "t3_project_list", arguments: {}, accounts });
  if (listed.ok) {
    const projects = extractItems(listed.data, ["projects", "items"]);
    const found = projects.find((p) => t3ProjectMatches(p, candidates));
    const id = found ? (asStr(found.id) ?? asStr(found.projectId)) : undefined;
    if (id) return id;
  }
  const created = await ctx.t3Code.call(t3Ctx, {
    tool: "t3_project_create",
    arguments: {
      workspaceRoot: repo,
      title: path.basename(repo) || "Project",
      createWorkspaceRootIfMissing: false,
    },
    accounts,
  });
  if (!created.ok) {
    throw new RunnerError(
      "bad_request",
      scrubOrcaText(created.error ?? "Could not register project in T3 Code", candidates),
    );
  }
  const createdObj = asObj(created.data);
  const projectObj = asObj(createdObj?.project) ?? createdObj;
  const id = asStr(projectObj?.id) ?? asStr(projectObj?.projectId);
  if (!id) throw new RunnerError("internal", "T3 Code did not return a project id");
  return id;
}

/** Executes one closed `dev.bridge` action on the runner. */
export async function handleDevBridge(
  ctx: DevBridgeContext,
  req: DevBridgeRequest,
): Promise<MachineReplies["dev.bridge"]> {
  const orca = ctx.orca ?? new OrcaBridge();

  if (req.action === "status") {
    const [orcaRes, t3Status] = await Promise.all([orca.status(ctx.signal), peekT3Status(ctx, req.accounts)]);
    const status: DevBridgeStatusReply = {
      orca: orcaRes.status,
      t3: t3Status,
      ...(orcaRes.agents.length > 0 ? { orcaAgents: orcaRes.agents } : {}),
    };
    return { status };
  }

  const { worktree, repo } = await resolveFolderPair(ctx, req.path, "repoPath" in req ? req.repoPath : undefined);
  const redactPaths = worktree === repo ? [worktree] : [worktree, repo];

  if (req.action === "inspect") {
    return { inspect: await doInspect(ctx, worktree, repo, req.accounts) };
  }

  if (req.action === "connect_orca") {
    const res = await orca.connectRepo(repo, ctx.signal);
    const inspect = await doInspect(ctx, worktree, repo);
    const action: DevBridgeActionReply = { ok: res.ok, inspect, ...(res.why ? { why: res.why } : {}) };
    return { action };
  }

  if (req.action === "activate_orca") {
    const res = await orca.activateWorktree(worktree, ctx.signal);
    const action: DevBridgeActionReply = { ok: res.ok, ...(res.why ? { why: res.why } : {}) };
    return { action };
  }

  if (req.action === "activate_t3") {
    if (!ctx.t3Code) {
      return { action: { ok: false, why: "T3 Code orchestration is not available on this runner" } };
    }
    const res = await ctx.t3Code.activateWorktree(worktree, ctx.signal, ctx.folder);
    const action: DevBridgeActionReply = {
      ok: res.ok,
      ...(res.why ? { why: scrubOrcaText(res.why, redactPaths).slice(0, 300) } : {}),
    };
    return { action };
  }

  if (req.action === "start_t3") {
    if (!ctx.t3Code) throw new RunnerError("unsupported", "T3 Code orchestration is not available on this runner");
    const prompt = req.prompt.trim().slice(0, DEV_BRIDGE_LIMITS.prompt);
    if (!prompt) throw new RunnerError("bad_request", "A prompt is required to start a T3 Code thread");
    const projectId = await ensureT3ProjectForFolder(ctx, repo, worktree, req.accounts);
    const derivedTitle =
      req.title?.trim() ||
      prompt
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) ||
      path.basename(worktree) ||
      "DEV session";
    const launchArgs: Record<string, unknown> = {
      projectId,
      title: derivedTitle.slice(0, DEV_BRIDGE_LIMITS.title),
      message: prompt,
      clientRequestId: req.clientRequestId,
      runtimeMode: "approval-required",
      workspaceStrategy: {
        type: "existing_worktree",
        worktreePath: worktree,
      },
      // T3 Code MCP schema requires BOTH `instanceId` and `model` inside `modelSelection`.
      ...(req.instanceId && req.model
        ? {
            modelSelection: {
              instanceId: req.instanceId,
              model: req.model,
            },
          }
        : {}),
    };
    const launched = await ctx.t3Code.call(t3CtxOf(ctx), {
      tool: "t3_thread_launch",
      arguments: launchArgs,
      accounts: req.accounts,
    });
    if (!launched.ok) {
      return {
        action: {
          ok: false,
          why: scrubOrcaText(launched.error ?? "T3 Code failed to launch thread", redactPaths).slice(0, 300),
        },
      };
    }
    const launchedObj = asObj(launched.data);
    const threadObj = asObj(launchedObj?.thread) ?? launchedObj;
    const session = threadObj ? (parseT3Session(threadObj, redactPaths) ?? undefined) : undefined;
    const inspect = await doInspect(ctx, worktree, repo, req.accounts);
    return { action: { ok: true, ...(session ? { session } : {}), inspect } };
  }

  if (req.action === "start_orca") {
    if (!isDevBridgeOrcaAgent(req.orcaAgent)) {
      throw new RunnerError("bad_request", `Unsupported Orca agent "${String(req.orcaAgent)}"`);
    }
    const prompt = req.prompt.trim().slice(0, DEV_BRIDGE_LIMITS.prompt);
    if (!prompt) throw new RunnerError("bad_request", "A prompt is required to start an Orca agent");
    const res = await orca.launchAgent(
      worktree,
      { agent: req.orcaAgent, prompt, ...(req.model ? { model: req.model } : {}) },
      ctx.signal,
    );
    const inspect = await doInspect(ctx, worktree, repo);
    const session = res.id ? inspect.sessions.find((s) => s.tool === "orca" && s.id === res.id) : undefined;
    return {
      action: {
        ok: res.ok,
        ...(session ? { session } : {}),
        inspect,
        ...(res.why ? { why: res.why } : {}),
      },
    };
  }

  // `read`, `send`, `stop`: ALWAYS re-derive session membership from a fresh inspect on this canonical worktree!
  const fresh = await doInspect(ctx, worktree, repo, req.accounts);
  const target = fresh.sessions.find((s) => s.tool === req.tool && s.id === req.sessionId);
  if (!target) {
    throw new RunnerError("not_found", "Session was not found in this mission's folder");
  }

  if (req.action === "read") {
    if (req.tool === "orca") {
      const out = await orca.readSession(worktree, target, req.limit ?? 30, ctx.signal);
      const read: DevBridgeReadReply = { session: target, text: out.text, truncated: out.truncated };
      return { read };
    }
    if (!ctx.t3Code) throw new RunnerError("unsupported", "T3 Code orchestration is not available on this runner");
    const reply = await ctx.t3Code.call(t3CtxOf(ctx), {
      tool: "t3_thread_read",
      arguments: { threadId: target.id, limit: Math.min(DEV_BRIDGE_LIMITS.readLimit, Math.max(1, req.limit ?? 30)) },
      accounts: req.accounts,
    });
    if (!reply.ok) {
      throw new RunnerError("bad_request", scrubOrcaText(reply.error ?? "Could not read T3 thread", redactPaths));
    }
    const raw = reply.text?.trim() || (reply.data !== undefined ? JSON.stringify(reply.data, null, 2) : "");
    const clean = scrubOrcaText(redactCommon(raw), redactPaths);
    const truncated = clean.length > DEV_BRIDGE_LIMITS.transcript;
    const text = truncated ? `${clean.slice(0, DEV_BRIDGE_LIMITS.transcript - 12)}\n[truncated]` : clean;
    return { read: { session: target, text, truncated } };
  }

  if (req.action === "send") {
    const msg = req.message.trim().slice(0, DEV_BRIDGE_LIMITS.message);
    if (!msg) throw new RunnerError("bad_request", "A message is required");
    if (req.tool === "orca") {
      if (!target.canSend) {
        throw new RunnerError("bad_request", "This Orca session cannot receive messages through the bridge");
      }
      const res = await orca.sendToAgent(target.id, msg, ctx.signal);
      const inspect = await doInspect(ctx, worktree, repo, req.accounts);
      return { action: { ok: res.ok, session: target, inspect, ...(res.why ? { why: res.why } : {}) } };
    }
    if (!ctx.t3Code) throw new RunnerError("unsupported", "T3 Code orchestration is not available on this runner");
    const mode = req.mode ?? "auto";
    const sent = await ctx.t3Code.call(t3CtxOf(ctx), {
      tool: "t3_thread_send",
      arguments: {
        threadId: target.id,
        message: msg,
        mode,
        ...(req.clientRequestId ? { clientRequestId: req.clientRequestId } : {}),
      },
      accounts: req.accounts,
    });
    const inspect = await doInspect(ctx, worktree, repo, req.accounts);
    return {
      action: {
        ok: sent.ok,
        session: inspect.sessions.find((s) => s.tool === "t3" && s.id === target.id) ?? target,
        inspect,
        ...(sent.ok
          ? {}
          : { why: scrubOrcaText(sent.error ?? "Could not steer T3 thread", redactPaths).slice(0, 300) }),
      },
    };
  }

  if (req.action === "answer_pending") {
    if (req.tool !== "t3") throw new RunnerError("bad_request", "Pending answers are supported only for T3 threads");
    if (!ctx.t3Code) throw new RunnerError("unsupported", "T3 Code orchestration is not available on this runner");
    const requestId = req.requestId.trim().slice(0, DEV_BRIDGE_LIMITS.id);
    const answer = req.answer.trim().slice(0, DEV_BRIDGE_LIMITS.answer);
    if (!requestId || !answer) throw new RunnerError("bad_request", "requestId and answer are required");

    // Read the pending question first to map the answer to T3 Code's exact question ID schema (`ProviderUserInputAnswers`).
    const readPending = await ctx.t3Code.call(t3CtxOf(ctx), {
      tool: "t3_pending_request",
      arguments: { action: "read", threadId: target.id, requestId },
      accounts: req.accounts,
    });
    if (!readPending.ok) {
      return {
        action: {
          ok: false,
          session: target,
          inspect: fresh,
          why: scrubOrcaText(readPending.error ?? "Could not read pending T3 question", redactPaths).slice(0, 300),
        },
      };
    }
    const readObj = asObj(readPending.data);
    const readKind = asStr(readObj?.kind) ?? asStr(readObj?.type);
    if (readKind !== undefined && readKind !== "user_input") {
      return {
        action: {
          ok: false,
          session: target,
          inspect: fresh,
          why: "Only pending user questions can be answered from DEV; open T3 Code for permission approvals.",
        },
      };
    }
    const readStatus = asStr(readObj?.status);
    if (readStatus !== undefined && readStatus !== "pending") {
      return {
        action: {
          ok: false,
          session: target,
          inspect: fresh,
          why: "This pending question is no longer open.",
        },
      };
    }
    const questions = extractItems(readPending.data, ["questions"]);
    const questionId = questions.length === 1 ? asStr(questions[0]?.id) : undefined;
    if (questions.length !== 1 || !questionId) {
      return {
        action: {
          ok: false,
          session: target,
          inspect: fresh,
          why:
            questions.length > 1
              ? "This request has multiple questions; open it in T3 Code to answer each one."
              : "Could not find a single answerable question in this pending request.",
        },
      };
    }
    const answered = await ctx.t3Code.call(t3CtxOf(ctx), {
      tool: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: target.id,
        requestId,
        answers: { [questionId]: answer },
      },
      accounts: req.accounts,
    });
    const inspect = await doInspect(ctx, worktree, repo, req.accounts);
    return {
      action: {
        ok: answered.ok,
        session: inspect.sessions.find((s) => s.tool === "t3" && s.id === target.id) ?? target,
        inspect,
        ...(answered.ok
          ? {}
          : {
              why: scrubOrcaText(answered.error ?? "Could not answer pending T3 question", redactPaths).slice(0, 300),
            }),
      },
    };
  }

  // `stop`: interrupts a single T3 thread (never `t3.stop`) or a verified Orca orchestration worker.
  if (req.tool === "orca") {
    if (!target.canStop || target.kind !== "worker") {
      throw new RunnerError("bad_request", "This Orca session does not support stopping through the bridge");
    }
    const res = await orca.stopWorker(target.id, ctx.signal);
    const inspect = await doInspect(ctx, worktree, repo, req.accounts);
    return { action: { ok: res.ok, session: target, inspect, ...(res.why ? { why: res.why } : {}) } };
  }
  if (!ctx.t3Code) throw new RunnerError("unsupported", "T3 Code orchestration is not available on this runner");
  const stopped = await ctx.t3Code.call(t3CtxOf(ctx), {
    tool: "t3_thread_interrupt",
    arguments: { threadId: target.id },
    accounts: req.accounts,
  });
  const inspect = await doInspect(ctx, worktree, repo, req.accounts);
  return {
    action: {
      ok: stopped.ok,
      session: inspect.sessions.find((s) => s.tool === "t3" && s.id === target.id) ?? target,
      inspect,
      ...(stopped.ok
        ? {}
        : { why: scrubOrcaText(stopped.error ?? "Could not interrupt T3 thread", redactPaths).slice(0, 300) }),
    },
  };
}
