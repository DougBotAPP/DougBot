/**
 * The Doug team's texts (docs/adr/doug-0063-protected-house-material.md §5): each template's instructions and each house
 * skill's body. They are not in this repository: the roster (names, roles, routines, which skills, descriptions) is, in
 * `agents/*.md` and `skills/<slug>/SKILL.md` with no body, and the server gets the texts at boot from where
 * `DOUG_TEAM_TEXTS` says (`loadDougTeamTexts`). Without them the Doug team is not offered. No imports: the tests'
 * preload sets them too.
 */

export interface DougTeamTexts {
  /** Each template's instructions, by its handle. */
  agents: Readonly<Record<string, string>>;
  /** Each house skill's body, by its slug. */
  skills: Readonly<Record<string, string>>;
}

let current: DougTeamTexts | null = null;
const listeners = new Set<() => void>();

/** The texts the server has, or null when it was given none. */
export const dougTeamTexts = () => current;

/**
 * Whether the Doug team can be made here: its texts were given, the right hand's among them (`doug`, the template the
 * team is led by). A bundle may lack others: those agents and skills are left out, the rest is offered.
 */
export const dougTeamTextsLoaded = () => dougAgentHere("doug");

/** Whether a template's instructions are among the texts. */
export const dougAgentHere = (handle: string) => Boolean(current?.agents[handle]?.trim());

/** Whether a house skill's text is among the texts. */
export const dougSkillHere = (slug: string) => Boolean(current?.skills[slug]?.trim());

/** Sets the texts (at boot, or a test's preload); null takes them away. */
export function setDougTeamTexts(texts: DougTeamTexts | null) {
  current = texts;
  for (const l of listeners) l();
}

/** Called whenever the texts change: what read them (the parsed templates, the fingerprints) reads them again. */
export function onDougTeamTexts(listener: () => void) {
  listeners.add(listener);
}

/** A Markdown file's body: what follows its frontmatter, or the whole file without one. */
export const bodyOf = (text: string) => {
  const m = /^---\n[\s\S]*?\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n?/g, "\n"));
  return (m ? (m[1] ?? "") : text).trim();
};

/** The texts as a bundle carries them (`{ agents, skills }`, strings by handle and slug), or a thrown error. */
export function textsOfBundle(value: unknown): DougTeamTexts {
  const o = (value ?? {}) as Record<string, unknown>;
  const map = (v: unknown, what: string) => {
    if (!v || typeof v !== "object") throw new Error(`The Doug team's texts have no ${what}`);
    const out: Record<string, string> = {};
    for (const [k, s] of Object.entries(v)) if (typeof s === "string") out[k] = bodyOf(s);
    return out;
  };
  return { agents: map(o.agents, "agents"), skills: map(o.skills, "skills") };
}
