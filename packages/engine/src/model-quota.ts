import { type ProviderError, siblingModels } from "@dougbot/providers";

/**
 * Models a key can't answer with for now (docs/adr/doug-0122): its daily quota is spent, or the provider doesn't offer
 * the model to it. Kept per workspace, key and model (`apiFailureKey`) so an "Automático" agent's next run goes
 * straight to another model of the same key. In memory, as the other provider holds (ADR doug-0094): after a restart
 * one refused call teaches it again.
 */
const spent = new Map<string, number>();

/** How long a model stays aside when the provider didn't say when it has room again. */
export const SPENT_MODEL_MS = 60 * 60_000;

export function noteSpentModel(key: string, error: Pick<ProviderError, "quota">, now = Date.now()) {
  spent.set(key, error.quota?.retryAt ?? now + SPENT_MODEL_MS);
}

export function modelSpent(key: string, now = Date.now()): boolean {
  const until = spent.get(key);
  if (until === undefined) return false;
  if (until > now) return true;
  spent.delete(key);
  return false;
}

/** A turn answered on it, or the workspace's keys changed (`orgId`): try again. */
export function forgetSpentModel(key: string) {
  spent.delete(key);
}

export function forgetSpentModels(orgId?: string) {
  for (const key of spent.keys()) if (!orgId || key.startsWith(`api:${orgId}:`)) spent.delete(key);
}

/**
 * The model an "Automático" run thinks with when its pick is set aside: the first of its provider's others that isn't,
 * and the pick itself otherwise. `keyOf` is the hold's key for a model on the same credential.
 */
export function unspentModel(model: string, keyOf: (model: string) => string, held: (key: string) => boolean): string {
  if (!modelSpent(keyOf(model))) return model;
  const free = siblingModels(model).filter((m) => !modelSpent(keyOf(m)));
  return free.find((m) => !held(keyOf(m))) ?? free[0] ?? model;
}
