import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * The Doug team's texts (docs/adr/doug-0063-protected-house-material.md §5,
 * docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md): each template's instructions and each house skill's
 * body. They are not in this repository: the roster (names, roles, routines, which skills, descriptions) is, in
 * `agents/*.md` and `skills/<slug>/SKILL.md` with no body, and the server gets the texts at boot from where
 * `DOUG_TEAM_TEXTS` says (`loadDougTeamTexts`). Without them the Doug team is not offered, and the apps say why
 * (`dougTeamTrouble`).
 *
 * Inside the server process, loaded texts are stored sealed in an in-memory AES-256-GCM vault keyed by a
 * process-ephemeral 256-bit random key that is zeroed on clear or replacement, so no persistent plaintext object graph
 * sits in module globals. Node's built-in `node:crypto` only: the Dockerfile build and test preload both load this.
 */

export interface DougTeamTexts {
  /** Each template's instructions, by its handle. */
  agents: Readonly<Record<string, string>>;
  /** Each house skill's body, by its slug. */
  skills: Readonly<Record<string, string>>;
  /**
   * A house skill's other files (its references), by slug and then by path relative to the skill's folder
   * (`references/tom.md`): read only by the server, like the body (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md).
   * Absent when the bundle has none.
   */
  skillFiles?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

interface SealedEntry {
  iv: Buffer;
  tag: Buffer;
  data: Buffer;
}

interface InMemoryCraftVault {
  key: Buffer;
  agents: Map<string, SealedEntry>;
  skills: Map<string, SealedEntry>;
  skillFiles: Map<string, Map<string, SealedEntry>>;
  /** Non-empty handles/slugs indexed at load time so presence checks need no decryption. */
  presentAgents: Set<string>;
  presentSkills: Set<string>;
}

const VAULT_IV_BYTES = 12;
const VAULT_TAG_BYTES = 16;

function sealVaultEntry(key: Buffer, aad: string, text: string): SealedEntry {
  const iv = randomBytes(VAULT_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: VAULT_TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), data };
}

function openVaultEntry(key: Buffer, aad: string, entry: SealedEntry): string {
  const decipher = createDecipheriv("aes-256-gcm", key, entry.iv, { authTagLength: VAULT_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(entry.tag);
  return Buffer.concat([decipher.update(entry.data), decipher.final()]).toString("utf8");
}

function buildVault(texts: DougTeamTexts): InMemoryCraftVault {
  const key = randomBytes(32);
  const agents = new Map<string, SealedEntry>();
  const skills = new Map<string, SealedEntry>();
  const skillFiles = new Map<string, Map<string, SealedEntry>>();
  const presentAgents = new Set<string>();
  const presentSkills = new Set<string>();
  for (const [handle, body] of Object.entries(texts.agents)) {
    agents.set(handle, sealVaultEntry(key, `agent:${handle}`, body));
    if (body.trim()) presentAgents.add(handle);
  }
  for (const [slug, body] of Object.entries(texts.skills)) {
    skills.set(slug, sealVaultEntry(key, `skill:${slug}`, body));
    if (body.trim()) presentSkills.add(slug);
  }
  if (texts.skillFiles) {
    for (const [slug, files] of Object.entries(texts.skillFiles)) {
      const m = new Map<string, SealedEntry>();
      for (const [path, body] of Object.entries(files)) {
        m.set(path, sealVaultEntry(key, `file:${slug}:${path}`, body));
      }
      if (m.size > 0) skillFiles.set(slug, m);
    }
  }
  return { key, agents, skills, skillFiles, presentAgents, presentSkills };
}

function shredVault(v: InMemoryCraftVault | null) {
  if (!v) return;
  v.key.fill(0);
  for (const e of v.agents.values()) e.data.fill(0);
  for (const e of v.skills.values()) e.data.fill(0);
  for (const files of v.skillFiles.values()) for (const e of files.values()) e.data.fill(0);
  v.agents.clear();
  v.skills.clear();
  v.skillFiles.clear();
  v.presentAgents.clear();
  v.presentSkills.clear();
}

let vault: InMemoryCraftVault | null = null;
const listeners = new Set<() => void>();

/** Reads one agent template's text from the in-memory sealed vault, or null if absent. */
export function getHouseAgentText(handle: string): string | null {
  if (!vault) return null;
  const entry = vault.agents.get(handle);
  return entry ? openVaultEntry(vault.key, `agent:${handle}`, entry) : null;
}

/** Reads one house skill's body from the in-memory sealed vault, or null if absent. */
export function getHouseSkillText(slug: string): string | null {
  if (!vault) return null;
  const entry = vault.skills.get(slug);
  return entry ? openVaultEntry(vault.key, `skill:${slug}`, entry) : null;
}

/** Reads one house skill's auxiliary files from the in-memory sealed vault. */
export function getHouseSkillFiles(slug: string): Readonly<Record<string, string>> {
  if (!vault) return {};
  const files = vault.skillFiles.get(slug);
  if (!files) return {};
  const out: Record<string, string> = {};
  for (const [path, entry] of files) out[path] = openVaultEntry(vault.key, `file:${slug}:${path}`, entry);
  return out;
}

/** Reads a single auxiliary file of a house skill from the in-memory sealed vault, or null if absent. */
export function getHouseSkillFileText(slug: string, path: string): string | null {
  if (!vault) return null;
  const entry = vault.skillFiles.get(slug)?.get(path);
  return entry ? openVaultEntry(vault.key, `file:${slug}:${path}`, entry) : null;
}

/**
 * The texts the server has (reconstructed on demand from the in-memory sealed vault), or null when it was given none.
 * Prefer the targeted `getHouseAgentText` / `getHouseSkillText` / `getHouseSkillFileText` readers on hot paths so only
 * the single requested entry is opened.
 */
export function dougTeamTexts(): DougTeamTexts | null {
  if (!vault) return null;
  const agents: Record<string, string> = {};
  for (const [handle, entry] of vault.agents) agents[handle] = openVaultEntry(vault.key, `agent:${handle}`, entry);
  const skills: Record<string, string> = {};
  for (const [slug, entry] of vault.skills) skills[slug] = openVaultEntry(vault.key, `skill:${slug}`, entry);
  if (vault.skillFiles.size === 0) return { agents, skills };
  const skillFiles: Record<string, Record<string, string>> = {};
  for (const [slug, files] of vault.skillFiles) {
    const out: Record<string, string> = {};
    for (const [path, entry] of files) out[path] = openVaultEntry(vault.key, `file:${slug}:${path}`, entry);
    skillFiles[slug] = out;
  }
  return { agents, skills, skillFiles };
}

/**
 * Whether the Doug team can be made here: its texts were given, the right hand's among them (`doug`, the template the
 * team is led by). A bundle may lack others: those agents and skills are left out, the rest is offered.
 */
export const dougTeamTextsLoaded = () => dougAgentHere("doug");

/** Whether a template's instructions are among the texts. */
export const dougAgentHere = (handle: string) => Boolean(vault?.presentAgents.has(handle));

/** Whether a house skill's text is among the texts. */
export const dougSkillHere = (slug: string) => Boolean(vault?.presentSkills.has(slug));

/** When the texts were last taken away, or when this process started while it never had them. */
let awaySince = new Date();

/** Where the present absence starts: what was said of the texts being away before it was of an earlier one. */
export const dougTeamAwaySince = () => awaySince;

/** Sets the texts into the in-memory sealed vault (at boot, or a test's preload); null shreds and clears them. */
export function setDougTeamTexts(texts: DougTeamTexts | null) {
  if (vault && !texts) awaySince = new Date();
  const prev = vault;
  vault = texts ? buildVault(texts) : null;
  shredVault(prev);
  if (texts) trouble = null;
  for (const l of listeners) l();
}

/**
 * Why a server that should have the team can't offer it, said to people instead of leaving the team out in silence
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md, addendum 2026-12-05). `opening`: the relay is being
 * asked for the key. `no_workspace`: the relay answers, and hands the key once the server has a workspace.
 * `relay_unreachable`: it gave no answer. `relay_refused`: it answered without releasing the key.
 * `relay_off`: the texts are sealed and neither a key nor the relay is here. `unreadable`:
 * they couldn't be read or opened.
 */
export const DOUG_TEAM_TROUBLES = [
  "opening",
  "no_workspace",
  "relay_unreachable",
  "relay_refused",
  "relay_off",
  "unreadable",
] as const;
export type DougTeamTrouble = (typeof DOUG_TEAM_TROUBLES)[number];

let trouble: { cause: DougTeamTrouble; retry?: () => Promise<void>; nextTryAt: Date | null } | null = null;

/**
 * Said at boot and after each try. `asking` is given while the server goes on asking: `retry` asks now, for a person
 * who tries again, and `nextTryAt` is when it asks by itself. Without it, the answer stands until a restart. Null:
 * nothing to say.
 */
export function setDougTeamTrouble(
  cause: DougTeamTrouble | null,
  asking?: { retry: () => Promise<void>; nextTryAt?: Date | null },
) {
  trouble = cause ? { cause, retry: asking?.retry, nextTryAt: asking?.nextTryAt ?? null } : null;
}

/** Why the team isn't offered, or null: it is, or this server was never given it. */
export const dougTeamTrouble = () => (dougTeamTextsLoaded() ? null : (trouble?.cause ?? null));

/**
 * Where the house's texts stand, for the screens: here; on their way (the server goes on asking, next at
 * `nextTryAt`, null while a try is the first one); or not coming until something changes and the server restarts.
 */
export type DougTextsState =
  | { state: "ready" }
  | { state: "waiting"; cause: DougTeamTrouble; nextTryAt: Date | null }
  | { state: "refused"; cause: DougTeamTrouble };

/** Null: this server was never given the texts, so there is nothing to say of them. */
export function dougTextsState(): DougTextsState | null {
  if (dougTeamTextsLoaded()) return { state: "ready" };
  if (!trouble) return null;
  const { cause, retry, nextTryAt } = trouble;
  return retry ? { state: "waiting", cause, nextTryAt } : { state: "refused", cause };
}

/** Asks again now where that can change anything; resolves once the answer is in. */
export async function retryDougTeam() {
  if (!dougTeamTextsLoaded()) await trouble?.retry?.();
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

/**
 * Whether a skill file's path stays inside its skill's folder: relative, with no `..`, no empty or `.` part and no
 * backslash, so nothing that serves it by path can be walked out of the skill.
 */
export function safeSkillFilePath(path: string) {
  if (!path || path.length > 200 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * The texts as a bundle carries them (`{ agents, skills, skillFiles? }`, strings by handle and slug, and a skill's other
 * files by slug and relative path), or a thrown error. A bundle without `skillFiles` reads as before.
 */
export function textsOfBundle(value: unknown): DougTeamTexts {
  const o = (value ?? {}) as Record<string, unknown>;
  const map = (v: unknown, what: string) => {
    if (!v || typeof v !== "object") throw new Error(`The Doug team's texts have no ${what}`);
    const out: Record<string, string> = {};
    for (const [k, s] of Object.entries(v)) if (typeof s === "string") out[k] = bodyOf(s);
    return out;
  };
  const texts: DougTeamTexts = { agents: map(o.agents, "agents"), skills: map(o.skills, "skills") };
  if (o.skillFiles === undefined || o.skillFiles === null) return texts;
  if (typeof o.skillFiles !== "object" || Array.isArray(o.skillFiles))
    throw new Error("The Doug team's texts have skill files that are not by skill");
  const skillFiles: Record<string, Record<string, string>> = {};
  for (const [slug, files] of Object.entries(o.skillFiles as Record<string, unknown>)) {
    if (!files || typeof files !== "object" || Array.isArray(files))
      throw new Error("The Doug team's texts have a skill's files that are not by path");
    const kept: Record<string, string> = {};
    for (const [path, text] of Object.entries(files as Record<string, unknown>))
      if (typeof text === "string" && safeSkillFilePath(path)) kept[path] = text.replace(/\r\n?/g, "\n");
    if (Object.keys(kept).length > 0) skillFiles[slug] = kept;
  }
  return Object.keys(skillFiles).length > 0 ? { ...texts, skillFiles } : texts;
}
