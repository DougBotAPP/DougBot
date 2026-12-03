/**
 * The image's half of the Doug team's texts (docs/adr/doug-0063-protected-house-material.md, addendum 2026-12-03):
 *
 *   bun packages/engine/scripts/doug-team-image.ts <in> <out>
 *
 * `<in>/texts.json` (the bundle `bun run doug-team:texts` writes, copied into the build's context and never into git)
 * goes to `<out>/doug-team-texts.json`, readable by the server's user, and `<in>` is removed from the code tree. With
 * no file, `<out>` stays empty. A file that can't be read, or lacks the text of a template or house skill of the roster,
 * fails the build. Runs before anything is installed: Node's modules and `texts.ts` only.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { textsOfBundle } from "../src/doug-team/texts";

const ROSTER = join(import.meta.dir, "../src/doug-team");

/** The roster's templates and house skills that have no text in the bundle. */
export function missingTexts(bundle: unknown, roster = ROSTER) {
  const texts = textsOfBundle(bundle);
  const agents = readdirSync(join(roster, "agents"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3));
  const skills = readdirSync(join(roster, "skills"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  return [
    ...agents.filter((a) => !texts.agents[a]).map((a) => `agents/${a}`),
    ...skills.filter((s) => !texts.skills[s]).map((s) => `skills/${s}`),
  ].sort();
}

/** Moves the context's bundle out of the code tree; false when there was none. */
export function takeTexts(input: string, out: string, roster = ROSTER) {
  mkdirSync(out, { recursive: true });
  chmodSync(out, 0o755);
  const file = join(input, "texts.json");
  if (!existsSync(file)) {
    rmSync(input, { recursive: true, force: true });
    return false;
  }
  const raw = readFileSync(file, "utf8");
  let bundle: unknown;
  try {
    bundle = JSON.parse(raw);
  } catch {
    // The parser's message quotes the file: it never reaches a build's log.
    throw new Error(`${file} is not JSON`);
  }
  const missing = missingTexts(bundle, roster);
  if (missing.length) throw new Error(`${file} lacks the text of: ${missing.join(", ")}`);
  const target = join(out, "doug-team-texts.json");
  writeFileSync(target, raw);
  chmodSync(target, 0o644);
  rmSync(input, { recursive: true, force: true });
  return true;
}

if (import.meta.main) {
  const [input, out] = process.argv.slice(2);
  if (!input || !out) {
    console.error("usage: bun packages/engine/scripts/doug-team-image.ts <in> <out>");
    process.exit(2);
  }
  try {
    console.log(
      takeTexts(input, out) ? "doug team: this image carries its texts" : "doug team: no texts in the context",
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
