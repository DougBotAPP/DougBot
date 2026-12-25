/** How long a run waits on its request before it goes on with what doesn't need it (`releaseSecretWaits`). */
export const SECRET_HOLD_MS = 15 * 60_000;

/**
 * Whether the request `s` still holds its run, as SQL text over that alias. The card of one the run went on without
 * stays open for the person, and nothing waits on it.
 */
export const secretHoldsRunIn = (s: string) =>
  `(${s}.status = 'pending' and ${s}.created_at > now() - interval '${SECRET_HOLD_MS} milliseconds')`;
