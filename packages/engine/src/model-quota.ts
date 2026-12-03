import { keyLacksModel, type ProviderError, siblingModels } from "@dougbot/providers";

/**
 * Models a key can't answer with for now (docs/adr/doug-0122): its daily quota is spent, or the provider doesn't offer
 * the model to it. Kept per workspace, key and model (`apiFailureKey`) so an "Automático" agent's next run goes
 * straight to another model of the same key. In memory, as the other provider holds (ADR doug-0094): after a restart
 * one refused call teaches it again.
 */
const spent = new Map<string, { until: number; lacked: boolean }>();

/** How long a model stays aside when the provider didn't say when it has room again. */
export const SPENT_MODEL_MS = 60 * 60_000;

export function noteSpentModel(key: string, error: Pick<ProviderError, "quota" | "status">, now = Date.now()) {
  spent.set(key, { until: error.quota?.retryAt ?? now + SPENT_MODEL_MS, lacked: keyLacksModel(error) });
}

export function modelSpent(key: string, now = Date.now()): boolean {
  const held = spent.get(key);
  if (!held) return false;
  if (held.until > now) return true;
  spent.delete(key);
  return false;
}

/** Aside because the key can't answer with it at all (`keyLacksModel`): even a fixed model gives way. */
export const modelLacked = (key: string, now = Date.now()): boolean =>
  modelSpent(key, now) && spent.get(key)?.lacked === true;

/** A turn answered on it, or the workspace's keys changed (`orgId`): try again. */
export function forgetSpentModel(key: string) {
  spent.delete(key);
}

export function forgetSpentModels(orgId?: string) {
  for (const key of spent.keys()) if (!orgId || key.startsWith(`api:${orgId}:`)) spent.delete(key);
}

/**
 * The model a run thinks with when its own is set aside ("Automático"'s pick, or a fixed model the key lacks): the first
 * of its provider's others that isn't, and the model itself otherwise. `keyOf` is the hold's key for a model on the same credential.
 */
export function unspentModel(model: string, keyOf: (model: string) => string, held: (key: string) => boolean): string {
  if (!modelSpent(keyOf(model))) return model;
  const free = siblingModels(model).filter((m) => !modelSpent(keyOf(m)));
  return free.find((m) => !held(keyOf(m))) ?? free[0] ?? model;
}
