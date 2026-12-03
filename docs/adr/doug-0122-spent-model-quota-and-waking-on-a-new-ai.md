# doug-0122: a spent model quota, and waking on a new AI

Status: accepted (2026-12-03). This instance's own; amends doug-0094.

## Context

A new install with a free Gemini key never got an answer: "Automático" picked a model whose free daily quota is 20
requests, the 429 read as an ordinary rate limit, and the run waited on a ladder of 2 to 60 minutes with a generic
note. Changing the AI or writing again didn't wake it. On the same key another model had quota, and the large tier's
model was not offered to new users at all.

## Decision

- A 429 that names a daily limit, or none on the key's tier, is a spent quota (`ProviderError.quota`, with when it
  renews if the provider says).
- An agent on "Automático" answers the same run with another model of the same provider on the same key, for a spent
  quota or a model the provider doesn't offer it, through the Model Gateway. The refusal is remembered per
  workspace, key and model (`model-quota.ts`), in memory as the other provider holds. A model a person fixed never
  changes.
- With no way out, the run waits for the renewal at once (never past the day a run waits at most) and its note says
  what happened, until when and what to do, in the reader's language.
- A run parked on a provider outage tries again at once when its agent's model or brain, a person's own AI for the
  right hand, or a workspace key changes. A person's new message tries it once too, except while it waits for a
  daily quota whose renewal is known.
- Stopping such a run is the ordinary cancel of a waiting run.

## Consequences

- A restart forgets the spent models: one refused call teaches each again.
- A key change wakes every parked run of the workspace; one whose AI didn't change spends one try.
