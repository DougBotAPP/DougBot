# doug-0220: Hardened encrypted house craft (`DOUGCRAFT2` + X25519) and 10x default bot upgrades

Status: accepted (2026-12-19) · This instance's own · Builds on doug-0063 (protected house material), doug-0136 (sealed
craft bundle `DOUGCRAFT1`), doug-0138 (CHESS studio blocks), doug-0137 (Junin T3 Code orchestrator), and doug-0010
(design review)

## Context

1. **Craft protection gaps.** `doug-0136` sealed the image's craft into `DOUGCRAFT1`, but five leaks remained:
   - `POST /api/wallet-relay/v1/craft/unlock` returned the single global master key (`DOUG_CRAFT_RELAY_KEY`) directly to
     every self-hosted installation, so capturing one key unlocked every public image's bundle permanently.
   - Loaded house texts stayed as a plain JS object graph in process memory.
   - `read_skill_file` returned raw source code of house scripts (`runsCode`), and `run_skill_script` wrote house
     scripts and reference guides permanently onto `.skills/<name>/` on paired computers.
   - `assertNoHouseMaterialLeak` ran on only five tools (`executor`, Drive artifacts, memory, strategies, editable
     skills), leaving `write_file`, `run_code`, `show_block`, issues, kanban, mail, WhatsApp, `say_now`, and all
     external MCP connectors unguarded; `copiesHouseMaterial` checked only raw plaintext shingles, missing base64, hex,
     URL-encoding, reversed text, ROT13, zero-width characters, and multi-field JSON splitting.
   - `deploy/publish-image.sh` still accepted unencrypted `.doug-texts/texts.json` without `DOUG_TEAM_SEAL_KEY`.
2. **Uneven default bot quality.** SONY had a deterministic pre-delivery QA gate (`check_video_edit`) and studio
   playbook, while MAX (`social-media`), ROSA (`rosa`), JUNIN (`junin`), MARK + QG de Tráfego, DOUG, KIARA, JOÃO, and
   NINA lacked matching deterministic QA gates and interactive studio playbooks.

## Decision

### 1. `DOUGCRAFT2`, ephemeral X25519 relay sessions, and an in-memory encrypted vault

- **`DOUGCRAFT2`** (`packages/engine/src/doug-team/sealed-bundle.ts`): adds a per-bundle 32-byte random salt and
  optional installation binding (`installation:<id>`) authenticated in both HKDF-SHA-256 `info` and AES-256-GCM AAD.
  `DOUGCRAFT1` stays readable for backward compatibility.
- **Zero master-key exposure (`POST /api/wallet-relay/v1/craft/session`)**: installations send a RAM-only ephemeral
  X25519 public key (`generateCraftKeyPair`). The relay opens its master bundle strictly inside its own memory,
  generates a fresh random 256-bit one-time session key, re-seals the bundle as `DOUGCRAFT2` bound to
  `installation:<id>`, wraps the session key with X25519 ECDH + HKDF-SHA-256 + AES-256-GCM (`wrapCraftKeyForClient`),
  and zeroes the session key. `DOUG_CRAFT_RELAY_KEY` never leaves the relay.
- **In-memory encrypted vault (`packages/engine/src/doug-team/texts.ts`)**: loaded prompts, house skills, and skill
  files are stored encrypted under a process-ephemeral 256-bit AES-256-GCM key and opened on demand; clearing or
  replacing texts zeroes the vault key and ciphertexts immediately.
- **Encrypted-only image publishing (`deploy/publish-image.sh`)**: refuses to publish an unencrypted `texts.json` unless
  `DOUG_TEAM_SEAL_KEY` is provided.
- **Universal craft compiler & sealer (`packages/engine/scripts/build-house-craft.ts`)**: upgrades any private bundle
  with each default bot's product-level QA rules and seals directly into `DOUGCRAFT2`, refusing git-tracked output paths.

### 2. Runtime exfiltration and script isolation

- **Anti-obfuscation detector (`packages/engine/src/doug-team/protected.ts`)**: `copiesHouseMaterial` now also scans
  base64, hex, URL-encoded, reversed (char & word), ROT13, zero-width-injected, and spaced-letter payloads, and
  `containsHouseMaterialInValue` inspects nested JSON objects/arrays both per-field and concatenated.
- **Universal Tool Gateway guard (`packages/engine/src/tools/gateway.ts`)**: blocks any tool call carrying copied or
  obfuscated house material (`house_material.exfiltration_blocked`, audited without content) and redacts leaked stdout
  from `run_code`, `read_file`, and `run_skill_script`. WhatsApp replies (`whatsapp/agent.ts`) and `say_now` are also
  screened.
- **Protected house scripts (`skill-tools.ts`, `sandbox-tools.ts`)**: `read_skill_file` refuses house scripts
  (`runsCode`); `run_skill_script` materializes only runnable code/JSON into an ephemeral `.skills/.house-run-<hex>/`
  directory and deletes it (`rm -rf`) immediately in `finally`, while `read_file`/`list_files`/`upload_file` refuse
  access to `.skills/.house-run-*`.

### 3. Deterministic 10x QA gates and studio playbooks for all default bots

- **`packages/engine/src/bot-craft/`** (`createBotCraftToolSource`, wired in `apps/server/src/engine.ts`, allowed in
  `run-policy.ts` and `cli-session/tool-catalog.ts`):
  - `check_social_piece` (MAX, CHESS): platform limits, IG/LinkedIn fold cutoffs, slide density, AI clichés, cross-brand
    isolation, 48h schedule gaps.
  - `check_ad_campaign` (MARK + all 9 QG de Tráfego specialists): exact ROAS/CPA/CTR/CPC/budget-cap/break-even math,
    Meta/Google/TikTok policy & copy limits, 3-concept diversity, UTM verification.
  - `check_engineering_delivery` (JUNIN & coder roles): secret/key leak scan, SQL/eval/TLS anti-patterns, debug
    leftovers, passing test/build command proof, plain-language summary.
  - `check_financial_doc` (KIARA, Financeiro): integer-cent math, Brazilian CPF/CNPJ mod-11 check digits, paused-client
    blocking, due-date & payment-method verification.
  - `check_seo_page` (JOÃO, CHESS): HTML parser auditing title, meta description, single H1 & heading tree, canonical,
    `noindex` traps, Open Graph, JSON-LD Schema.org validity, image `alt` coverage, and GEO readiness.
  - `check_trend_report` (NINA, Pesquisador de Growth, CHESS, MAX): real `https://` source verification, 30-day recency
    window, uncited-stat detection, duplicate detection, and brand content angle check.
- **ROSA design QA upgrades (`design-check.ts`, `design-reviews.ts`)**: cliché system font detection (`isClicheSystemFont`)
  and standalone pre-flight `check_design_piece` tool before `send_design_for_review`.
- **Expanded Studio Playbooks (`chess-studio.ts`, `t3-code/playbook.ts`, `context.ts`)**: every one of the 19 default
  Doug team bots (`doug`, `social-media`/MAX, `rosa`, `junin`, `mark` + 9 traffic specialists, `chess`, `sony`, `kiara`,
  `joao`, `nina`) now receives a tailored interactive Studio Playbook pinned in `FIRST` (`cli-session/lean.ts`) requiring
  its deterministic QA gate before delivery.

## Addendum: Pen-test Hardening

Following a white-box adversarial audit of the `doug-0220` design, six additional hardening controls were enforced:

1. **Legacy relay unlock disabled by default (`craft.ts`, `config/schema.ts`)**: `POST /craft/unlock` and
   `GET /craft/bundle` return `410 legacy_unlock_disabled` unless `DOUG_CRAFT_ALLOW_LEGACY_UNLOCK=on` is explicitly set,
   ensuring `DOUG_CRAFT_RELAY_KEY` never leaves the relay.
2. **BuildKit secret sealing in Docker (`Dockerfile`, `publish-image.sh`, `doug-team-image.ts`)**: `publish-image.sh`
   passes `--secret id=doug_team_seal_key,env=DOUG_TEAM_SEAL_KEY` and `Dockerfile` runs
   `doug-team-image.ts --require-sealed` with `DOUG_TEAM_SEAL_KEY_FILE=/run/secrets/doug_team_seal_key` plus
   `test ! -e /doug-texts/doug-team-texts.json`, so plaintext JSON can never ship in an image.
3. **Client session binding, anti-downgrade, and TTL enforcement (`doug-texts-unlock.ts`, `wallet-relay.ts`)**:
   installations verify `binding === "installation:" + localId`, refuse silent 404 downgrade unless opted in, and refuse
   expired kept session credentials offline (`expiresAt`).
4. **Universal output DLP, approved runs, live stream & file export/upload guards (`gateway.ts`, `sandbox-tools.ts`)**:
   house material redaction covers both `output.content` and `output.data` across all non-skill-loader tools and
   `runApproved`; `execLive` screens rolling stdout/stderr windows before publishing `agent.tool.output`; `export_file`
   and `upload_file` scan text bytes before saving/uploading to Drive.
5. **Anti-padding & sliding-window DLP (`protected.ts`)**: `containsHouseMaterialInValue` traverses all fields without
   aborting on giant padding strings/arrays, `deobfuscatedCandidates` scans overlapping windows across large payloads,
   and shingle thresholds tightened (`SHINGLE=6`, `LEAK_AT=8`, `FILE_LEAK_AT=20`).
6. **Lazy vault getters & CLI plugin cleanup (`doug-team/index.ts`, `runner/cli-skills.ts`, `runner/brain.ts`)**:
   `dougAgents()`/`dougSkills()` resolve text lazily from the encrypted vault rather than pinning plaintext strings in
   module globals, and the runner wipes `<root>/skills/<agentId>` when the last CLI process for that agent exits.

## Consequences & Security Boundary

- Zero plaintext house material exists in git, published images, desktop/native packages, database rows, API responses,
  run steps, tool calls, or persistent computer folders, and `DOUG_CRAFT_RELAY_KEY` never leaves DougBot's relay.
- **Cryptographic limit on self-hosted servers**: if a self-hosted server calls an external LLM API directly from its own
  machine, its root operator still controls that machine's process memory and outbound TLS proxy. Making prompt
  extraction mathematically impossible even against a root server operator requires keeping prompt assembly and LLM
  forwarding strictly inside DougBot Cloud / a confidential server-side relay so decrypted craft never enters the
  customer's process.
