# doug-0133: Task rules go into that task's skill in the same turn

Status: accepted (2026-12-04). This instance's own; amends ADR 0096 and ADR 0120.

## Context

When a person tells an agent how they want a specific kind of task done — its format, section order, required fields, or a recurring correction — the instruction belongs in that task's skill rather than in long-term memory or delayed background reflection. Previously:

1. In-turn instructions either waited for the background memory reviewer (`doug-0096`) or fell into `remember`, where task rules were paraphrased into general facts and competed with the agent's default chat habits (`# Conduct`, brief replies).
2. `update_skill` only accepted a full `body` rewrite, risking accidental edits or omissions to untouched instructions, and `create_skill` was hidden behind `find_tools` (`RARE_TOOLS` / deferred MCP tools), slowing or preventing first-turn creation.
3. A background reviewer run or `decayAgentSkills` could rewrite or archive a skill that held a person's explicit instructions, or copy the same task rule into long-term memory.

Parts of this design (same-turn patching/creation, `## Review notes` preservation, duplicate task suppression, memory overlap deduplication, and reply-format scoring) are adapted from `milind-soni/OpenMausBot` (Apache-2.0, PR #8427).

## Decision

### 1. Same-turn creation and exact-passage patching (`context/skill-rules.ts`, `context/learned-skills.ts`, `skill-tools.ts`)

- `update_skill` accepts either full `body` or exact-passage `old_text` + `new_text` (`patchSkillBody`) plus optional `person_rules: boolean`. Only unique verbatim matches in the loaded skill apply, keeping surrounding instructions untouched.
- `create_skill` accepts `person_rules: boolean` and is offered directly alongside `update_skill` and `load_skill` (removed from `RARE_TOOLS`; added to `DIRECT_TOOLS` and `ALWAYS_LOADED`), while keeping system + tool prompt descriptions within `OI_CEILING_CHARS` (`40,000`).
- Person-rule skills are marked in `skills.metadata` and `skill_revisions.metadata` (`{ source: "person-rule", personRules: true }` via `markPersonRulesMetadata` and `holdsPersonRules`) with no Drizzle migration required. When `create_skill` (`person_rules: true`) would duplicate an existing person-rule skill (`personRuleSkillFor` normalizing EN/PT-BR accents, plurals, filler words, and `Use when`/`Use quando` clauses), creation is refused and directs the agent to patch the existing skill instead.

### 2. Permission and trust boundaries (`skillUpdateVerdict`, `proposals.ts`)

- Only a person's own words in the conversation (`ownWords`) can create a skill or stamp `personRules: true` via `update_skill`; pages, files, connected tools (`learnTrust === "low"`), and background routines cannot.
- Pure permission verdicts (`skillUpdateVerdict`):
  - House skills, another agent's skills, and locked agent skills remain forbidden (`ForbiddenError`).
  - Personal skills (`ownerUserId`) only update for their owner (applying directly when typed by the owner).
  - Organization agent skills apply immediately when `editsAgent` holds for the speaker (or when no person is behind a non-reviewed run), and otherwise create a reviewable proposal (`why: "person"`).
  - Non-script proposals targeting an agent's own skill may be decided by anyone who `editsAgent` (`mayDecide`), clearing `agentSkills.installedRevision` on acceptance; scripts still require `manage_agents`.

### 3. Prompt priority (`skillsPromptBlock`, `load_skill`, `jobSkills`)

- `enabledSkills` and `buildRunContext` (`skillsPromptBlock`) list person-rule and learned skills first under `## Your learned skills (follow with priority — from what people told you)`, instructing the agent to load matching skills before replying and follow their format, order, sections, and required fields over general chat habits.
- `jobSkills` orders `personRules` skills first for CLI sessions.
- `load_skill` prepends a priority reinforcement line for the agent's own unlocked skills and person-rule skills (without changing list-item formatting or house-skill redaction).

### 4. Protecting task rules from background overwrites, decay, and memory duplication

- `decayAgentSkills` exempts `holdsPersonRules` skills from inactivity archival.
- `executor.ts` reports `skillCommitted` alongside `memoryCommitted` to `recordReviewTurn`, resetting the review turn counter when a skill was written in-turn without advancing the cursor past unreviewed context.
- Background memory review (`loadAgentReviewSkills`, `memoryReviewPrompt`, `acceptedSkillSuggestion`, `runSkillWriter`) marks person-rule skills and skills written in the reviewed chat as `noteOnly`. Neither `automatic` nor `ask` mode rewrites them: any new non-duplicate follow-up pitfall is appended as a single line under `## Review notes` (`withReviewNote`), and duplicate notes or duplicate `create` suggestions already covered (`heldByPersonRuleSkill` / `personRuleSkillFor`) are suppressed.
- `applyMemoryReview` (`memory-review-apply.ts`) and `learnRun` (`context/learn.ts`) suppress `preference`/`lesson` entries already captured in a person-rule skill (`heldByPersonRuleSkill`), and `learnRun` skips `skillFixes` targeting person-rule slugs.
