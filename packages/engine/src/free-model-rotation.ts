import type { PlanUsage } from "@dougbot/adapters";
import { and, type Executor, eq, schema } from "@dougbot/db";
import {
  isOpencodeFreeModel,
  MODEL_LIMIT_HOLD_MS,
  modelLimitOf,
  OPENCODE_DEFAULT_MODEL,
  OPENCODE_FREE_MODELS,
} from "@dougbot/providers/plans";

/**
 * OpenCode's free models stand in for each other (docs/adr/doug-0122, addendum 2026-12-10): a free model at its limit
 * hands the turn to the next free model of the same computer, so a person who can't pay keeps talking while one
 * model's cap renews. Free for free, the cost never changes, so a person's own pick gives way too; it comes back as
 * soon as its limit is over. Kept in memory per computer, account and model, as the other model holds
 * (`model-quota.ts`); an OpenCode key's account keeps its models' limits in its row too (`PlanUsage.models`), read
 * here after a restart.
 *
 * This is the only place a free model's limit is kept: never as its account's (`notePlanLimit`), which held every other
 * model of the account, the one a person picked next included (addendum 2026-12-15).
 */
interface Hold {
  until: number;
  /** The refusal said when it resets; else `until` is only when it is asked again. */
  known: boolean;
}
const MAX_SPENT_FREE_MODELS = 4_096;
const spent = new Map<string, Hold>();

function setSpentHold(key: string, hold: Hold, now: number) {
  spent.delete(key);
  if (spent.size >= MAX_SPENT_FREE_MODELS) {
    for (const [k, v] of spent) {
      if (v.until <= now) spent.delete(k);
    }
    while (spent.size >= MAX_SPENT_FREE_MODELS) {
      const oldest = spent.keys().next().value;
      if (oldest === undefined) break;
      spent.delete(oldest);
    }
  }
  spent.set(key, hold);
}

const keyOf = (machineId: string, accountId: string | null | undefined, model: string) =>
  `${machineId}|${accountId ?? ""}|${model}`;

/** "Automático" of an OpenCode key refused at the free limit: the key has no Go, so it runs on the free models too. */
const AUTO = "auto";
/** Every free model of the computer at its limit: until the first one is back. */
const TIER = "*";

const isAuto = (model: string | null | undefined) => !model || model.toLowerCase() === AUTO;

/** OpenCode's words for a free model's limit ("Free usage limit reached…"), never a Go plan's. */
export const isFreeRefusal = (message: string) => /\bfree (?:usage|tier)\b/i.test(message);

/**
 * The free model a turn runs: the one chosen when it is free; with none chosen ("Automático" or empty) on the free
 * tier (no account), OpenCode's CLI default. Null when the turn isn't on a free model.
 */
export function freeModelOf(model: string | null | undefined, accountId: string | null | undefined): string | null {
  if (model && !isAuto(model)) return isOpencodeFreeModel(model) ? model : null;
  return accountId ? null : OPENCODE_DEFAULT_MODEL;
}

/** `freeModelOf`, and the model a key's "Automático" runs while it is known to be on the free models. */
export function freeModelNow(
  machineId: string,
  accountId: string | null | undefined,
  model: string | null | undefined,
  now = Date.now(),
): string | null {
  return (
    freeModelOf(model, accountId) ??
    (isAuto(model) && holdOf(machineId, accountId, AUTO, now) !== null ? OPENCODE_DEFAULT_MODEL : null)
  );
}

/** A key's "Automático" was refused at the free limit: for as long as that holds, its turns start on a free model. */
export function noteAutoOnFree(
  machineId: string,
  accountId: string | null | undefined,
  resetsAt?: string,
  now = Date.now(),
) {
  noteSpentFreeModel(machineId, accountId, AUTO, resetsAt, now);
}

/** What holds an entry; null when nothing does. */
function holdOf(machineId: string, accountId: string | null | undefined, model: string, now: number): Hold | null {
  const key = keyOf(machineId, accountId, model);
  const hold = spent.get(key);
  if (!hold) return null;
  if (hold.until > now) return hold;
  spent.delete(key);
  return null;
}

/** A free model refused at its limit: aside until `resetsAt`, else `MODEL_LIMIT_HOLD_MS`. */
export function noteSpentFreeModel(
  machineId: string,
  accountId: string | null | undefined,
  model: string,
  resetsAt?: string,
  now = Date.now(),
) {
  const until = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const known = until > now;
  setSpentHold(keyOf(machineId, accountId, model), { until: known ? until : now + MODEL_LIMIT_HOLD_MS, known }, now);
}

/** Both readings must release a model before it can stand in. A reset persisted before restart still counts. */
function modelHold(
  machineId: string,
  accountId: string | null | undefined,
  model: string,
  now: number,
  usage?: PlanUsage | null,
): Hold | null {
  const local = holdOf(machineId, accountId, model, now);
  const saved = modelLimitOf(usage?.models, model, now);
  if (!saved) return local;
  const until =
    saved.until ??
    (saved.region || saved.off ? Infinity : Date.parse(usage?.models?.[model]?.at ?? "") + MODEL_LIMIT_HOLD_MS);
  return local && local.until >= until ? local : { until, known: saved.until !== null };
}

export function freeModelHeld(
  machineId: string,
  accountId: string | null | undefined,
  model: string,
  now = Date.now(),
  usage?: PlanUsage | null,
): boolean {
  return modelHold(machineId, accountId, model, now, usage) !== null;
}

/**
 * The limit that holds a turn of `model` on OpenCode's free models: only with every one of them at its limit, the
 * turn's own included, and until the first is back. While one has room the turn runs on it, and a model nobody saw
 * refused is always asked. `until` null: OpenCode didn't say when it resets. Undefined: the turn isn't on a free model, so its account's limits say.
 */
export function freeTierLimit(
  machineId: string,
  accountId: string | null | undefined,
  model: string | null | undefined,
  now = Date.now(),
  usage?: PlanUsage | null,
): { until: number | null } | null | undefined {
  const from = freeModelNow(machineId, accountId, model, now);
  if (!from) return undefined;
  const tier = holdOf(machineId, accountId, TIER, now);
  if (!tier || !freeModelHeld(machineId, accountId, from, now, usage)) return null;
  return { until: tier.known ? tier.until : null };
}

/** A turn on the model went through: it isn't spent any more, nor is every one of them. */
export function forgetSpentFreeModel(machineId: string, accountId: string | null | undefined, model: string) {
  spent.delete(keyOf(machineId, accountId, model));
  spent.delete(keyOf(machineId, accountId, TIER));
}

/** Every free limit seen on an account is over (signed in again, "Verificar de novo"). */
export function forgetFreeLimits(machineId: string, accountId: string | null | undefined) {
  const prefix = keyOf(machineId, accountId, "");
  for (const key of spent.keys()) if (key.startsWith(prefix)) spent.delete(key);
}

/** For tests. */
export function resetFreeModelRotation() {
  spent.clear();
}

export interface FreeModel {
  id: string;
  label: string;
}

/** OpenCode's free models on a computer: what its CLI listed as free, else OpenCode's own free list, in that order. */
export async function freeModelsOn(db: Executor, orgId: string, machineId: string): Promise<FreeModel[]> {
  const [row] = await db
    .select({ executors: schema.machines.executors })
    .from(schema.machines)
    .where(and(eq(schema.machines.orgId, orgId), eq(schema.machines.id, machineId)));
  const listed = (row?.executors.opencode?.models ?? []).filter((m) => m.free === true || isOpencodeFreeModel(m.id));
  const models = listed.length ? listed : OPENCODE_FREE_MODELS;
  return models.map((m) => ({ id: m.id, label: freeModelLabel(m.id, m.label) }));
}

/** What people call a free model: its listed label, else its id without `opencode/`. */
export function freeModelLabel(id: string, label?: string): string {
  return label || OPENCODE_FREE_MODELS.find((m) => m.id === id)?.label || id.replace(/^opencode\//, "");
}

/**
 * The free model that answers in place of `from`: the first of `models` after it, round the list, that isn't held.
 * Null when every other one is at its limit too, which then holds the turns on them (`freeTierLimit`).
 */
export function nextFreeModel(
  machineId: string,
  accountId: string | null | undefined,
  from: string,
  models: readonly FreeModel[],
  now = Date.now(),
  usage?: PlanUsage | null,
): FreeModel | null {
  const at = models.findIndex((m) => m.id === from);
  const order = at < 0 ? models : [...models.slice(at + 1), ...models.slice(0, at)];
  const tier = keyOf(machineId, accountId, TIER);
  let first = modelHold(machineId, accountId, from, now, usage);
  for (const model of order) {
    if (model.id === from) continue;
    const hold = modelHold(machineId, accountId, model.id, now, usage);
    if (!hold) {
      spent.delete(tier);
      return model;
    }
    if (first && hold.until < first.until) first = hold;
  }
  if (first) setSpentHold(tier, first, now);
  else spent.delete(tier);
  return null;
}
