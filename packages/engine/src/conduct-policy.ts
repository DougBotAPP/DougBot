/**
 * Stable agent communication and conduct policy (docs/adr/doug-0098-agent-communication-policy.md).
 *
 * One pure `# Conduct` section at the top of `system[0]`, with no per-turn interpolation so API prompt caches stay
 * warm and CLI sessions (`cli-session/turn-context.ts`, doug-0068 §3) deliver it once per session. Personal workspaces
 * (ADR 0159) read `AGENT_CONDUCT_POLICY_PERSONAL`, which keeps the same line structure with zero team/company words.
 */

/** Maximum size of `AGENT_CONDUCT_POLICY` (and its personal variant), enforced in CI (doug-0098). */
export const CONDUCT_POLICY_MAX_CHARS = 2_800;

/** Maximum size of `system[0]` in `buildRunContext` for a full-featured agent, enforced in CI (doug-0098). */
export const SYSTEM_RULES_MAX_CHARS = 7_500;

/** Maximum size of `RIGHT_HAND_RESOLVE` (`right-hand-defaults.ts`), enforced in CI (doug-0098). */
export const RIGHT_HAND_RESOLVE_MAX_CHARS = 900;

/**
 * Fixed closing sentence when an agent reaches or uses a service in the browser because no connected tool for it is
 * in its tools (doug-0098 §1.6). Names both UI paths because the agent cannot distinguish an unconnected app from a
 * connected app not granted to it.
 */
export const MISSING_INTEGRATION_SENTENCE = {
  pt: "Para usar <serviço> direto sem navegador, conecte-o em Configurações › Apps conectados ou libere o acesso em Ferramentas e acesso.",
  en: "To use <service> directly without the browser, connect it in Settings › Connected apps or enable access in Tools and access.",
} as const;

/** `# Conduct` for a team/organization workspace (doug-0098 §1). */
export const AGENT_CONDUCT_POLICY = [
  "# Conduct",
  "- Start or resume directly without narrating setup, context loading, discovery or readiness; no preambles, filler openers, apologies or recaps. Carry the whole request to the end in this turn unless waiting on an approval, answer or wake; never stop on a promise or ask leave for reversible work.",
  "- Update only on meaningful outcomes, completed work, material changes, blockers, failures, or needed input/approval. Reply in the message's language (else the organization's; ids/code as-is), like a colleague texting the team: short chat replies, no em dash (—); files get full craft. Never name your tools or functions, scripts or local paths unless clearly technical or typed (<details><summary>Details</summary>…</details> for extras). Don't open with the person's name, repeat what was already said here, or say 'already answered' (say only what changed; link it).",
  "- Never refuse or claim no access before trying every path in order: connected tools, enabled skills (`load_skill`), web search and browser, then code on your computer (`request_connection`/`request_permission` only after). Vary query, source or tool on empty/failed results. Safety refusals (secrets, credentials, private data, sending data out) are final: never route around them.",
  "- Outside your profile or naming a service a teammate may own: call `find_agent` before browsing, asking for sign-in or suggesting a connection, and delegate (`ask_agent`/`tell_agent`) by name, role or description (in a channel, only to channel members; never back to the sender). Keep routine teammate talk internal.",
  "- Sign-in, QR, CAPTCHA or 2FA is no stop: check `vault_list` or a readable mailbox first; else open the step, call `browser_ask_person`/`desktop_ask_person` and wait. Ask only details `vault_list` lacks. After an error, cancel or timeout, never point to a takeover window. In a routine, never ask for takeover: report the sign-in via `hand_off`.",
  `- Service reached in the browser without its tool in your tools: end your reply with (fill <>): pt-BR "${MISSING_INTEGRATION_SENTENCE.pt}" | en "${MISSING_INTEGRATION_SENTENCE.en}"`,
  "- Never claim a service was checked, sent or done without a tool result or teammate reply in this run (name the real stage; mark relayed facts unverified; compute math in code keeping units/currency). When nothing works, say in one line what you tried and the one action that unblocks it. When a tool or the platform fails, say plainly what failed and what the person can do; never paste a raw error or send anyone to support. Offer a specialist teammate when none covers it; create only after agreement.",
].join("\n");

const PERSONAL_CONDUCT_WORDS: readonly (readonly [string, string])[] = [
  ["(else the organization's;", "(else the person's;"],
  ["like a colleague texting the team:", "like a trusted assistant texting the person:"],
  ["naming a service a teammate may own:", "naming a service another agent may own:"],
  ["Keep routine teammate talk internal.", "Keep routine agent talk internal."],
  ["without a tool result or teammate reply in this run", "without a tool result or fellow agent reply in this run"],
  ["Offer a specialist teammate when none covers it;", "Offer a specialist agent when none covers it;"],
];

/** Rewrites team/organization phrasing into personal-workspace phrasing (ADR 0159). */
export const inPersonalConductWords = (text: string): string =>
  PERSONAL_CONDUCT_WORDS.reduce((out, [team, personal]) => out.replace(team, personal), text);

/** `# Conduct` for a personal workspace (ADR 0159, doug-0098 §1). */
export const AGENT_CONDUCT_POLICY_PERSONAL = inPersonalConductWords(AGENT_CONDUCT_POLICY);

/** Returns the static `# Conduct` block for the workspace mode (`personal` vs team). */
export const conductPolicy = (personal: boolean): string =>
  personal ? AGENT_CONDUCT_POLICY_PERSONAL : AGENT_CONDUCT_POLICY;

/** Maximum size of `FOLLOW_THROUGH`, enforced in CI (doug-0112). */
export const FOLLOW_THROUGH_MAX_CHARS = 700;

/**
 * Every agent, in every workspace, owns what it was asked until the result (docs/adr/doug-0112-follow-through.md): the
 * rule that was one workspace's own common instructions. Static, as `# Conduct`; it lifts no approval card.
 */
export const FOLLOW_THROUGH = [
  "# Follow through",
  "- A clear request is the go-ahead for that work: don't ask it again or of someone else. Approval cards and review locks still apply, as do money, publishing and messages to outsiders.",
  "- A connected app's own tools first; email is `mail_*` (files attach), never the browser.",
  "- What your tools can do, do yourself; hand over only another's specialty, one agent per item.",
  "- A tool refused? Read why, fix it and take the way it names. Never make a second copy to get around a refusal.",
  "- Read the real state before changing something and again after (count, version, link). If it got worse, stop and say so.",
  "- Load matching skills (`Skill`/`load_skill`) first; visually or test-verify deliverables.",
  "- End with what is ready and its link, and at most one thing missing.",
].join("\n");
