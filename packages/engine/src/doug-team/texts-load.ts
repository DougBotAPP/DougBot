import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { bodyOf, type DougTeamTexts, textsOfBundle } from "./texts";

/**
 * The texts the image carries when it was built with them (docs/adr/doug-0063-protected-house-material.md, addendum
 * 2026-12-03; `scripts/doug-team-image.ts`): outside the code tree, the web app and `FILES_DIR`, so no route serves it.
 */
export const BUNDLED_DOUG_TEAM_TEXTS = "/usr/local/share/dougbot/doug-team-texts.json";

/**
 * Where this server reads the texts from: what `DOUG_TEAM_TEXTS` says, nowhere when it says `off`, and without it the
 * file the image carries, when there is one.
 */
export function dougTeamTextsSource(configured: string | undefined, bundled = BUNDLED_DOUG_TEAM_TEXTS) {
  const own = configured?.trim();
  if (own) return own.toLowerCase() === "off" ? null : own;
  return existsSync(bundled) ? bundled : null;
}

/**
 * Where the server gets the Doug team's texts at boot (`DOUG_TEAM_TEXTS`, docs/adr/doug-0063-protected-house-material.md
 * §5): an `https://` address answering the bundle as JSON (`{ "agents": {handle: text}, "skills": {slug: text} }`, read
 * with `DOUG_TEAM_TEXTS_TOKEN` as a bearer token, the way a private repository's raw file is), a `.json` file of that
 * bundle, or a folder laid out as the material is (`agents/<handle>.md`, `skills/<slug>/SKILL.md`). The text of a file
 * is its body: a frontmatter, when there is one, is the roster's and is left out.
 */
export async function loadDougTeamTexts(
  source: string,
  options: { token?: string; fetch?: typeof fetch } = {},
): Promise<DougTeamTexts> {
  if (/^https:\/\//i.test(source)) {
    const res = await (options.fetch ?? fetch)(source, {
      headers: {
        accept: "application/json",
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`The Doug team's texts answered ${res.status}`);
    return textsOfBundle(await res.json());
  }
  if (!existsSync(source)) throw new Error("The Doug team's texts are not where DOUG_TEAM_TEXTS says");
  if (statSync(source).isFile()) return textsOfBundle(JSON.parse(readFileSync(source, "utf8")));
  return textsOfFolder(source);
}

/** The texts of a folder laid out as the material is. */
export function textsOfFolder(dir: string): DougTeamTexts {
  const agents: Record<string, string> = {};
  const skills: Record<string, string> = {};
  const agentsDir = join(dir, "agents");
  if (existsSync(agentsDir))
    for (const f of readdirSync(agentsDir))
      if (f.endsWith(".md")) agents[f.slice(0, -3)] = bodyOf(readFileSync(join(agentsDir, f), "utf8"));
  const skillsDir = join(dir, "skills");
  if (existsSync(skillsDir))
    for (const d of readdirSync(skillsDir, { withFileTypes: true })) {
      const file = join(skillsDir, d.name, "SKILL.md");
      if (d.isDirectory() && existsSync(file)) skills[d.name] = bodyOf(readFileSync(file, "utf8"));
    }
  return { agents, skills };
}
