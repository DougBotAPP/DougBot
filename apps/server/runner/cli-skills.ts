import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BrainTurnRequest } from "@dougbot/adapters/machine-protocol";

/**
 * An agent's skills as Claude Code loads its own (docs/adr/doug-0068-agent-as-cli-session.md §6): a plugin folder the
 * runner owns (never the agent's folder, which the agent can write, so nothing planted there loads), one
 * `skills/<slug>/SKILL.md` per skill, passed with `--plugin-dir`. Written again whole for each process that starts;
 * the CLI reads it when it starts, so a changed skill reaches the next process (and its words the turn's context
 * update, §3).
 */

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Most skills one turn carries, and the most text of one skill. */
export const SKILLS_MAX = 100;
export const SKILL_BODY_MAX = 64 * 1024;
const DESCRIPTION_MAX = 1024;

export type CliSkill = NonNullable<BrainTurnRequest["skills"]>[number];

/** The skills a request may carry: well formed and within their limits; anything else is dropped. */
export function cliSkillsOf(skills: unknown): CliSkill[] {
  if (!Array.isArray(skills)) return [];
  const seen = new Set<string>();
  const out: CliSkill[] = [];
  for (const s of skills.slice(0, SKILLS_MAX)) {
    if (typeof s !== "object" || s === null) continue;
    const { slug, description, body } = s as Record<string, unknown>;
    if (typeof slug !== "string" || !SLUG.test(slug) || seen.has(slug)) continue;
    if (typeof description !== "string" || typeof body !== "string" || body.length > SKILL_BODY_MAX) continue;
    seen.add(slug);
    out.push({ slug, description: description.replace(/\s+/g, " ").trim().slice(0, DESCRIPTION_MAX), body });
  }
  return out;
}

/** A skill's SKILL.md: the frontmatter Claude Code reads (its name, when to use it), then its text. */
export const skillMarkdown = (s: CliSkill) =>
  `---\nname: ${s.slug}\ndescription: ${JSON.stringify(s.description)}\n---\n\n${s.body.trim()}\n`;

const PLUGIN_MANIFEST = `${JSON.stringify({ name: "agent-skills", version: "1.0.0", description: "This agent's skills." })}\n`;
const PLUGIN_MANIFEST_BYTES = BigInt(Buffer.byteLength(PLUGIN_MANIFEST, "utf8"));
const SKILLS_CACHE_MAX = 256;
const writtenSkills = new Map<
  string,
  { skills: readonly CliSkill[]; pluginIno: bigint; pluginMtimeNs: bigint; pluginCtimeNs: bigint }
>();

function sameSkills(a: readonly CliSkill[], b: readonly CliSkill[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || x.slug !== y.slug || x.description !== y.description || x.body !== y.body) return false;
  }
  return true;
}

/**
 * Writes the agent's skills plugin under `root` (`<runner home>/brains/skills/<agent>`, mode 700/600) and returns its
 * folder, or null when there are none (an old folder is removed).
 */
export function writeSkillsPlugin(root: string, agentId: string, skills: readonly CliSkill[]): string | null {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(agentId)) return null;
  const dir = path.join(root, "skills", agentId);
  const key = path.resolve(dir);
  if (skills.length === 0) {
    writtenSkills.delete(key);
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  const pluginJson = path.join(dir, ".claude-plugin", "plugin.json");
  const prev = writtenSkills.get(key);
  if (prev && sameSkills(prev.skills, skills)) {
    try {
      const st = statSync(pluginJson, { bigint: true });
      if (
        st.isFile() &&
        st.ino === prev.pluginIno &&
        st.mtimeNs === prev.pluginMtimeNs &&
        st.ctimeNs === prev.pluginCtimeNs &&
        st.size === PLUGIN_MANIFEST_BYTES
      ) {
        return dir;
      }
    } catch {
      // Missing or replaced on disk: rewrite below.
    }
  }
  writtenSkills.delete(key);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true, mode: 0o700 });
  writeFileSync(pluginJson, PLUGIN_MANIFEST, { mode: 0o600 });
  for (const s of skills) {
    const folder = path.join(dir, "skills", s.slug);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(folder, "SKILL.md"), skillMarkdown(s), { mode: 0o600 });
  }
  try {
    const st = statSync(pluginJson, { bigint: true });
    if (writtenSkills.size >= SKILLS_CACHE_MAX) writtenSkills.clear();
    writtenSkills.set(key, {
      skills: skills.map((s) => ({ slug: s.slug, description: s.description, body: s.body })),
      pluginIno: st.ino,
      pluginMtimeNs: st.mtimeNs,
      pluginCtimeNs: st.ctimeNs,
    });
  } catch {
    // Stat failed; next call will rewrite.
  }
  return dir;
}
