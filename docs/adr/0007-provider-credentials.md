# 0007. Provider credentials and the Model Gateway

- Status: Accepted
- Date: 2026-10-14
- Bring-your-own keys in both editions; a platform key and KMS only on the Cloud.

## Decision

**Credentials** (`provider_credentials`) belong to the organization. Envelope encryption:

1. A fresh random 256-bit data key encrypts the API key (AES-256-GCM).
2. A `KeyWrapper` adapter wraps the data key. Core: `local:v1`, a key derived from `AGENTES_SECRET` (HKDF, purpose `provider-credentials-kek`). Cloud: a KMS module.
3. Both ciphertexts are bound to `provider-credential|<org_id>|<id>` as associated data: a row copied into another organization does not decrypt.
4. `kek_id` is stored per row; old wrappers stay usable for unwrapping (`legacyKeyWrappers`) during rotation.
5. Only `key_hint` (last 4 characters) is ever returned by the API. Data keys are zeroed after use.

**The Model Gateway** (`@dougbot/engine` `createModelGateway`) is the only code that calls a model. For each call it:

1. loads the agent (org-scoped) and its model from `MODEL_CATALOG`;
2. **checks the budget before calling**: month-to-date spend of the agent (UTC calendar month, from `usage_records`) must be below `monthly_budget_nano_usd`, else `BudgetExceededError` and no call;
3. decrypts the agent's credential, or asks the `PlatformCredentials` adapter when the agent has none (core: none → `MissingCredentialError`);
4. streams through the `ModelProvider` interface (`@dougbot/providers`);
5. writes a `usage_records` row with `org_id`, `agent_id`, `run_id`, credential, tokens (input, output, cache read/write) and cost.

**Providers.** `createAnthropicProvider` uses the official SDK's streaming (`client.beta.messages.stream` + `finalMessage()`), a cache breakpoint on the system prompt, and Anthropic's server-side refusal fallback (`fallbacks: "default"`) for models flagged in the catalog (Sonnet 5.5, Opus 5.5). Errors become `ProviderError { retryable }`. Tests use `createFakeProvider`.

**Prices** are integers in nano-USD per token in `MODEL_CATALOG` (Sonnet 5.5: $2 / $10 per MTok; Haiku 5.5: $0.10 / $0.50, long-context rates above 100K prompt tokens). Cost is computed with the model that actually answered (a fallback may differ) and stored, so history is never repriced.

## Consequences

- Keys never reach the client and never appear in logs; they live in memory only during a call.
- The budget check is not a reservation: concurrent runs of one agent can overshoot by up to one call each. A reservation (or `SELECT … FOR UPDATE` on a per-agent counter) is a follow-up if that matters.
- A call that fails mid-stream records no usage (the provider reports usage at the end). Accepted for now.
- Models outside the catalog are rejected at agent creation: every call must be priceable.

## Addendum 2026-11-23: a key the provider refused

A saved key existed or it didn't: an agent on a key its provider had stopped knowing (wrong, expired or deleted) read as having an AI. The "Conectar uma IA" card an agent offered for it reads whether its agents have an AI, so it showed as already connected, with no button, and the person had no way to the dialog from the conversation.

- `provider_credentials.refused_at` (added at boot in `EXTRA_COLUMNS`): set when a call on that key gets the provider's "I don't know this key" (a 401, `keyRefusalOf` "invalid") from the Model Gateway or a refused "Testar" (`checkCredential`); cleared by a call on it that answers, a passing check, a new key (`rotateCredential`) or the same key saved again (`createCredential`). `markCredentialRefused` and `clearCredentialRefusal` in `credentials.ts`.
- `hasModelCredential` counts a refused key as none, so `agentAiState` says `no_ai` (`no_key`) and the card keeps its button. The key itself still resolves for a call: the mark is what the screens read, never a lock.
- No credit and no access are not marked: they are fixed at the provider with the same key, and nothing here would know when.
- The card, once done, keeps a quiet "Conectar outra" for whoever may connect: what the server knows of a key can still be behind the provider, and the card is never a dead end.

## Addendum (2026-12-18): the tokens of sign-in providers

`accounts` kept in plain text what Google, Apple and GitHub give at sign-in (`accessToken`, `refreshToken`, `idToken`), so a copy of the database was enough to use them. They are now sealed with AES-256-GCM under a key of their own derived from `AGENTES_SECRET` (`account-tokens`), each bound to its column, as `sealed:v1.…` (`sealAccountToken`, `openAccountToken` in `crypto.ts`; applied by Better Auth's adapter through `sealedAccountTokens` in `apps/server/src/auth.ts`).

- No migration: the columns are the same. A row in plain text reads as it is and is sealed when the person next signs in with that provider; nobody is signed out. Until then it stays in plain text.
- The prefix, not `v1.`, tells the two apart: some providers' own tokens start with `v1.`.
- With another `AGENTES_SECRET` a token reads as null, never an error: signing in stores a new one. What is lost is revoking Apple's sign-in when the account is deleted.
- A server put back on an older version reads a sealed token as the token itself. Signing in doesn't use it, so it works; only that same revocation fails.

Not chosen: envelope encryption, as for model keys (a wrapped data key needs two more columns per token, and these open in-process on the sign-in path), and Better Auth's `encryptOAuthTokens`, which leaves `idToken` in plain text.
