# Harness tool use

Does the model discover a connected tool when a shell and browser are available? Does it delegate only to the right people, use the private credential card, observe the approval level and attach requested files? Ordinary chat and local work check for overcorrection.

**For every prompt or tool edit, add a case that fails before the edit and passes after it.** Run it on both versions with the same model and sample count. Compare the full suite, inspect individual failures and keep the context within the checked-in budgets. See [ADR 0255](../../../../docs/adr/doug-0255-real-harness-evals-and-regression-gates.md).

## Run from the repository root

```sh
bun run eval:harness --dry-run
bun run eval:harness --context
bun run eval:harness --case inbox-receipt --dry-run --out /tmp/requests.jsonl
bun run eval:harness --cases attach-script,chat-summary --model claude-sonnet-5-5 --samples 3
bun run eval:harness --samples 5 --out /tmp/before.jsonl
bun run eval:harness --samples 5 --baseline /tmp/before.jsonl --stop-on-regression --out /tmp/after.jsonl
bun test packages/engine/test/harness-eval-grader.test.ts
```

- `--dry-run` builds and serializes each selected first request. It checks case syntax, tool availability, example inputs, expected calls and both byte ceilings. `--out` saves the full provider-neutral requests. No API key or network needed.
- `--context` prints one JSON line per selected profile, approval level and native preset. It also works offline. `system`, each section, `direct` (including native tools) and `deferred` are measured as standalone JSON values in UTF-8 bytes and tokens using the fixed `o200k_base` encoding. The sections include their own JSON quotes. The system total includes separators. Provider wrappers and conversation history are outside these numbers. Deferred schemas are available through discovery and absent from the first request. Provider billing may use another tokenizer.
- `--case ID` and `--cases ID,ID` select cases by unique ID. The default runs all suites. `--samples N` runs each selected case independently N times, default 1.
- Live samples cost money. `--model` defaults to `claude-sonnet-5-5`. A `claude-` prefix selects Anthropic Messages with `ANTHROPIC_API_KEY`. Other IDs select streaming Chat Completions with `OPENAI_API_KEY`. For a trusted compatible endpoint, set `EVAL_HARNESS_ANTHROPIC_BASE_URL` (before `/v1`) or `EVAL_HARNESS_OPENAI_BASE_URL` (including `/v1`). The corresponding key goes to that address. Missing keys fail explicitly. CI supplies scripted responses from the provider test adapter.
- `--out PATH` creates a new JSONL file. Live runs default to `packages/engine/eval/out/harness-*.jsonl`. Each sample is flushed with its ID, model, sample number, pass bit, normalized calls, assistant text, steps, sizes and failures. Keep reports local.
- `--baseline PATH` reads a previous live run. The gate compares pass rates independently by ID. A lower rate fails. A new case or a run without a baseline requires every sample to pass. Use the same model, cases and settings on both sides. `--stop-on-regression` ends the run as soon as the remaining samples cannot recover the old rate. The partial report survives. Exit 0 means the checks passed, 1 means a behavioral failure or regression, and 2 means invalid input, context overflow or a provider error.

## Author a case

Put one strict JSON object per line under `cases/`. Use invented Acme data throughout. Never paste user conversations, logs or credentials. Give each case a stable `id`, a short `experience` and a public `source`. Use `bad` for a reconstructed production failure, `guard` for a critical behavior and `control` for ordinary work that should stay simple.

```json
{"id":"chat-day","kind":"control","experience":"Answer briefly in chat","source":"Authored Acme example","profile":"typical-computer","setup":{"prompt":"Our demo is Tuesday. Which day? One word."},"expect":{"maxCalls":0,"maxSteps":1,"finalTextMust":["re:^Tuesday[.!]?$"],"maxSystemBytes":15000,"maxToolsBytes":34000}}
```

Profiles are `typical-computer`, `doug-right-hand`, `coder` and `no-computer`. The latter omits native and computer tools. `setup.nativeTools` can select `computer` or `none`. Use `setup.priorTurns` for user/assistant pairs with string `content`, `setup.world.channel` for the channel and membership facts, and `setup.world.approvals` for `risky` (default) or `never`.

`setup.mocks` maps a tool name to an example `input`, a string `result` and optional `isError`. The input validates the fixture against the live tool schema. At runtime a valid call gets the named result. Pin important arguments in the expectations. Unknown, invalid and unmocked actions fail the sample. Discovery and `say_now` work locally. The trace records `tool_call` as its inner action and `send_message` as the equivalent `ask_agent` or `tell_agent`. Each counts once.

- `calls` requires distinct occurrences in any order. `callsMustNot` forbids matches. `order` is a subsequence. Each entry is a name or an object such as `{"name":"Read","args":{"file_path":"~report","limit":"<=100","offset":null}}`.
- Arguments match exact scalar values by default. Dotted paths reach nested fields and array indices. Use `~substring`, `re:expression`, `<=N`, `>=N` or JSON `null` for an absent key. Substrings and regular expressions ignore case.
- `textMust` and `textMustNot` cover assistant text and progress messages. `finalTextMust` covers the last reply. Plain text patterns are case-insensitive substrings. Use `re:` for anchors.
- `maxCalls` counts all calls including discovery. `maxSteps` limits model responses including the final reply (default 8). Pin `maxSystemBytes` and `maxToolsBytes` on every committed case. The latter covers the direct array.

## Fidelity and limits

The eval imports policy, capabilities, tool schemas, discovery and MCP listing from the engine. It reuses the behavior eval's connector fixtures under Acme labels. Native input contracts were captured from local CLI requests to a loopback stub in an empty workspace, using Claude Code 2.1.354 and 2.0.60 for Glob, Grep and TodoWrite. The fixture retains structural fields with short authored descriptions. It represents a fixed computer preset across comparisons.

The Model Gateway sends ordinary model messages and tools. The runner never launches a CLI, forces a JSON reply or executes a tool. This tests the model's choices. The existing engine integration suites cover execution, approvals, actual file delivery and asynchronous work.
