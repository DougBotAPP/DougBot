import { ProviderError, systemText } from "@dougbot/providers";
import { BudgetExceededError, MissingCredentialError } from "../../src/errors";
import type { ModelGateway } from "../../src/gateway";
import { judgmentErrorOf } from "../../src/jev-outcomes";
import { createJevJudge, type Judge } from "../../src/judge";
import { checkCondition, type ScreenObservation, type ScreenSurface } from "../../src/screen";
import type { ToolContext } from "../../src/tools/types";
import { createWebTaskToolSource, navigatorTurnOf } from "../../src/web-task";
import { directTargets, models, type Route } from "./routes";
import { type Task, tasks, type Workbench } from "./workbench";

export interface Placement {
  task: Task;
  route: Route;
  round: number;
  warmup: boolean;
}

interface Event {
  kind: "planner" | "jev" | "observe" | "capture" | "action";
  name: string;
  ms: number;
  firstTextMs?: number;
  reportedOutputTokens?: number;
  afterVerification?: boolean;
  error?: string;
  status?: number;
  holds?: number;
  complete?: number;
  pending?: number;
  needsAnswer?: number;
  phase?: "plan" | "final_check";
}

export interface Result {
  completion?: "receipt" | "planner";
  success: boolean;
  verified: boolean;
  error: string | null;
  verifiedMs: number | null;
  totalMs: number | null;
  events: Event[];
}

export function failed(error: string): Result {
  return { success: false, verified: false, error, verifiedMs: null, totalMs: null, events: [] };
}

function errorOf(error: unknown, event: Event, native: boolean) {
  if (error instanceof BudgetExceededError) return "budget";
  if (error instanceof MissingCredentialError) return "missing_credential";
  if (error instanceof ProviderError) {
    if (typeof error.status === "number") event.status = error.status;
    return event.status ? `http_${event.status}` : "provider";
  }
  if (event.kind === "jev") return `jev_${judgmentErrorOf(error)}`;
  return event.kind === "planner" ? "gateway" : native ? "linux" : "browser";
}

export function matchesModel(route: Route, model: string) {
  const expected = models[route];
  return (
    model === expected || (model.startsWith(expected) && /^-\d{4}-\d{2}-\d{2}$/.test(model.slice(expected.length)))
  );
}

interface Trial {
  task: Task;
  route: Route;
  context: ToolContext;
  gateway: ModelGateway;
  measureProvider?: boolean;
  ui: Workbench;
  jevKey?: string;
  http?: typeof fetch;
  timeoutMs: number;
  maxCalls: number;
}

export async function runTrial(input: Trial): Promise<Result> {
  const { task, route, context, gateway, ui, jevKey } = input;
  const direct = directTargets(route);
  const native = ui.kind === "desktop";
  if (!direct && !jevKey) return failed("missing_jev_key");
  const controller = new AbortController();
  const { signal } = controller;
  const events: Event[] = [];
  const started = performance.now();
  let verifiedMs: number | null = null;
  let failure: string | null = null;
  let calls = 0;
  let last: ScreenObservation | null = null;
  let ended = false;
  let receipt = false;
  const elapsed = () => Math.round(performance.now() - started);
  const stop = (error: string) => {
    failure ??= error;
    controller.abort();
  };
  async function timed<Value>(kind: Event["kind"], name: string, run: (event: Event) => Promise<Value>) {
    signal.throwIfAborted();
    const event: Event = { kind, name, ms: 0 };
    events.push(event);
    const start = performance.now();
    const cancel = () => {
      event.ms = Math.round(performance.now() - start);
      event.error = failure ?? "timeout";
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const value = await run(event);
      signal.throwIfAborted();
      return value;
    } catch (error) {
      if (kind === "planner" && error instanceof ProviderError && error.silent && !signal.aborted) {
        event.error = "first_output_timeout";
        throw error;
      }
      event.error = failure ?? errorOf(error, event, native);
      stop(event.error);
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (!signal.aborted) event.ms = Math.round(performance.now() - start);
    }
  }
  const judge: Judge = {
    name: direct ? "disabled" : "jev",
    async ask(request) {
      if (!jevKey || direct) throw new Error("direct_targets_only");
      return timed("jev", request.kind, async (event) => {
        event.phase = ended ? "final_check" : "plan";
        const jev = createJevJudge({
          gateway,
          key: jevKey,
          fetch: (async (url, init) => {
            const response = await (input.http ?? fetch)(url, {
              ...init,
              signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
              redirect: "error",
            });
            event.status = response.status;
            return response;
          }) as typeof fetch,
        });
        const answers = await jev.ask(request);
        event.holds = answers.holds?.noul;
        event.complete = answers.complete?.noul;
        event.pending = answers.pending?.noul;
        event.needsAnswer = answers.needsAnswer?.noul;
        return answers;
      });
    },
  };
  const model = models[route];
  const navigator = createWebTaskToolSource({
    verifyReceipt: route === "receipt" || route === "patient",
    models: [model],
    judge,
    vision: () => !direct && !native,
    gateway: {
      navigatorReady: gateway.navigatorReady,
      async stream(call) {
        if (++calls > input.maxCalls) {
          stop("call_limit");
          throw new Error("call_limit");
        }
        return timed("planner", model, async (event) => {
          const startedCall = performance.now();
          let firstTextMs: number | undefined;
          const result = await gateway.stream({
            ...call,
            firstOutputMs: route === "patient" ? undefined : call.firstOutputMs,
            onDelta(text) {
              if (text.length) firstTextMs ??= Math.round(performance.now() - startedCall);
              call.onDelta(text);
            },
            system: `${systemText(call.system)}\n\n${scope} ${instruction}`,
            navigator: route === "astra" ? undefined : { model },
            effort: route === "astra" ? "low" : "none",
            checkUsageCap: true,
          });
          if (!matchesModel(route, result.model)) {
            stop("unexpected_model");
            throw new Error("unexpected_model");
          }
          event.name = result.model;
          if (input.measureProvider) {
            if (firstTextMs !== undefined) event.firstTextMs = firstTextMs;
            if (!result.usageEstimated && result.usage.outputTokens > 0) {
              event.reportedOutputTokens = result.usage.outputTokens;
            }
          }
          const turn = navigatorTurnOf(result.text);
          if (!turn) event.error = "invalid_plan";
          if (turn && "stuck" in turn) failure = "stuck";
          ended = !!turn && "done" in turn;
          return result;
        });
      },
    },
  }).navigator;
  function surface(onLook: (observation: ScreenObservation) => void): ScreenSurface {
    const look = (observation: ScreenObservation) => {
      last = observation;
      if (ui.verified()) verifiedMs ??= elapsed();
      onLook(observation);
      return observation;
    };
    return {
      kind: ui.kind,
      observe: () => timed("observe", "snapshot", async () => look(await ui.observe())),
      perform: (action, options) =>
        timed("action", action.kind, async (event) => {
          if (verifiedMs !== null && action.kind !== "pause") event.afterVerification = true;
          const outcome = await ui.perform(action, options);
          if (outcome.ok && outcome.observation) look(outcome.observation);
          if (!outcome.ok) event.error = "action_failed";
          return outcome;
        }),
      capture: () => timed("capture", "jpeg", async () => (await ui.capture?.()) ?? null),
    };
  }
  const instruction = direct
    ? "Decide directly using numbered refs. No judge is available: omit expect, until and find."
    : "Use numbered refs or describe targets. Include an expect on the final action for the screen judge.";
  const scope = native
    ? "Stay in this local GTK app. Click radio options, use fill for text boxes and check/uncheck for checkboxes."
    : "Stay on this local page.";
  async function drive() {
    const answer = await navigator.run(
      { ...context, signal },
      { task: tasks[task].prompt, url: null, contact: null },
      { scope: context.runId, where: "local fixture", surface, dismiss: false },
    );
    receipt = answer.data?.completion === "receipt";
    if (answer.isError || !(ended || receipt)) failure ??= events.at(-1)?.error ?? "navigator";
    if (!failure && !direct && last && !events.some((event) => event.kind === "jev")) {
      await checkCondition({
        judge,
        orgId: context.orgId,
        agentId: context.agentId,
        runId: context.runId,
        condition: tasks[task].prompt,
        observation: last,
      });
    }
  }
  const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  const timeout = setTimeout(() => stop("timeout"), input.timeoutMs);
  const work = drive().catch(() => {
    failure ??= "navigator";
  });
  await Promise.race([work, aborted]);
  clearTimeout(timeout);
  const totalMs = elapsed();
  const verified = ui.verified();
  if (signal.aborted) await Promise.race([work, Bun.sleep(500)]);
  if (!verified) failure ??= "ui_mismatch";
  return {
    success: !failure,
    error: failure,
    verified,
    verifiedMs,
    totalMs,
    events,
    ...(receipt ? { completion: "receipt" } : ended ? { completion: "planner" } : {}),
  };
}
