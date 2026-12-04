/**
 * The image's half of the Doug team's texts (docs/adr/doug-0063-protected-house-material.md, addendum 2026-12-03):
 *
 *   bun packages/engine/scripts/doug-team-image.ts <in> <out>   the build: `<in>/texts.json` into `<out>`
 *   bun packages/engine/scripts/doug-team-image.ts --check      the same verdict on a bundle from stdin
 *
 * The published image is public, so it only takes a bundle the cleaning made for it: marked with the cleaning's
 * version and the SHA-256 of its content, without the skills whose authorship is in doubt and without the lines the
 * cleaning replaces, with a text for every other template and house skill of the roster. Anything else (no file, a
 * broken or incomplete one, the original) leaves the image without the team: the build says why and goes on. What it
 * prints names files and rules, never the text. `<in>` is removed from the code tree either way, and `<out>` gets
 * `doug-team-texts.status`, the verdict in one line, beside `doug-team-texts.json` when it was taken.
 *
 * Runs before anything is installed: Node's modules and `texts.ts` only.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { textsOfBundle } from "../src/doug-team/texts";

const ROSTER = join(import.meta.dir, "../src/doug-team");

export const CLEANING_VERSION = 1;

export interface ImageRules {
  /** House skills kept out of the public image while their authorship is in doubt. */
  withheld: readonly string[];
  /** SHA-256 of those skills' texts, white space collapsed: refused under any name. */
  textHashes: ReadonlySet<string>;
  /** SHA-256 of the lines the cleaning replaces, white space collapsed: a bundle that holds one wasn't cleaned. */
  lineHashes: ReadonlySet<string>;
}

export const IMAGE_RULES: ImageRules = {
  withheld: [
    "direcao-de-cena-ia",
    "estudar-referencia",
    "motion-editorial-papel",
    "reels-de-imovel-por-renders",
    "roteiro-reel-cinematografico",
  ],
  textHashes: new Set([
    "b8bfc079d07bc01ccc7c9953785967f81f8981ee67a9ae33c231a711b5dbcb32",
    "76b4529271d744084938ffe471920b4ff9766089933b52ae8ed7f7585619defb",
    "62888cc112c2ff008f53a4d6d3357ef442991ead418afa397821dd08f6324f1f",
    "aba5c71ebb6df349244d24e168c0b851c957c5d4e1d8392e6aa4fa7ba8f4d8b9",
    "488c2140bdaae174b2f7368c812ebaccd563804cea461b0584aae1856e43e9f5",
    "170630d96eff5051ee36e770c111c80115941f18513396f52c69e688b23b1a80",
    "93e91d81a4c9184b33a6e4a32f816ae2d5654e6b823f5d7666b751e3705cad0b",
  ]),
  lineHashes: new Set([
    "3dad79dd13a92ed5e9642184a7cbbc2f43bd23f4492d665c717be419cdb34f78",
    "b76e5e26ec0a14eeb0f3a72c8f73e5abdf1a5380a9c374693c6407a37e6dadd6",
    "d6a50356dbd4febd6ddbeb069808511519c7d8b682e5d49dc17732fd05e529bd",
    "2c77ba594c991cf67decb895b2d7dcb64dfd311e8fcd88a394a230b314be6a05",
    "bbb87dfd85b081e742f61e54a29898b9256c22c6c0c622a983aaa3a273ba8fee",
  ]),
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const normalized = (text: string) => text.replace(/\s+/g, " ").trim();
export const hashOf = (text: string) => sha256(normalized(text));

type Bundle = { agents: Record<string, string>; skills: Record<string, string> };

/** The content's SHA-256 as the cleaning marks it: each text under its kind and name, in name order. */
export function contentDigest(bundle: Bundle) {
  const hash = createHash("sha256");
  for (const kind of ["agents", "skills"] as const)
    for (const name of Object.keys(bundle[kind]).sort()) hash.update(`${kind}/${name}\0${bundle[kind][name]}\0`);
  return hash.digest("hex");
}

function rosterOf(roster: string) {
  const agents = readdirSync(join(roster, "agents"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3));
  const skills = readdirSync(join(roster, "skills"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  return { agents, skills };
}

/** The roster's templates and house skills that have no text in the bundle. */
export function missingTexts(bundle: unknown, roster = ROSTER) {
  const texts = textsOfBundle(bundle);
  const all = rosterOf(roster);
  return [
    ...all.agents.filter((a) => !texts.agents[a]).map((a) => `agents/${a}`),
    ...all.skills.filter((s) => !texts.skills[s]).map((s) => `skills/${s}`),
  ].sort();
}

const isTexts = (v: unknown): v is Record<string, string> =>
  Boolean(v) &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.values(v as object).every((s) => typeof s === "string");

/** Why a bundle can't go into the public image, or null when it can. */
export function refusalOf(raw: string, roster = ROSTER, rules = IMAGE_RULES): string | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // The parser's message quotes the file: it never reaches a build's log.
    return "the file is not JSON";
  }
  const { agents, skills, cleaned, ...rest } = (value ?? {}) as Record<string, unknown>;
  if (!isTexts(agents) || !isTexts(skills) || Object.keys(rest).length > 0)
    return "the file is not a bundle of the texts ({ agents, skills, cleaned })";
  const bundle = { agents, skills };
  const held = rules.withheld.filter((s) => s in skills);
  if (held.length) return `it holds skills kept out of the public image: ${held.join(", ")}`;
  for (const [kind, texts] of Object.entries(bundle))
    for (const [name, text] of Object.entries(texts)) {
      const body = textsOfBundle({ agents: { it: text }, skills: {} }).agents.it ?? "";
      if (rules.textHashes.has(hashOf(body))) return `${kind}/${name} is a text kept out of the public image`;
      if (text.split("\n").some((line) => rules.lineHashes.has(hashOf(line))))
        return `${kind}/${name} holds a line the cleaning replaces`;
    }
  const mark = cleaned as { version?: unknown; sha256?: unknown } | undefined;
  if (!mark) return "it has no mark of the cleaning (`cleaned`): the original is never published";
  if (mark.version !== CLEANING_VERSION) return `it was cleaned by another version (this one is ${CLEANING_VERSION})`;
  if (mark.sha256 !== contentDigest(bundle)) return "its content is not what the cleaning marked (changed or cut)";
  const missing = missingTexts(bundle, roster).filter((m) => !rules.withheld.some((s) => m === `skills/${s}`));
  if (missing.length) return `it lacks the text of: ${missing.join(", ")}`;
  return null;
}

const WITHOUT = "WARNING: doug team: this image goes WITHOUT the Doug team";

/** Moves the context's bundle out of the code tree. Never throws on a bad file: the image goes without it. */
export function takeTexts(input: string, out: string, roster = ROSTER, rules = IMAGE_RULES) {
  mkdirSync(out, { recursive: true });
  chmodSync(out, 0o755);
  const file = join(input, "texts.json");
  let carried = false;
  let verdict = `${WITHOUT}: no texts in the context (.doug-texts/texts.json)`;
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, "utf8");
      const refusal = refusalOf(raw, roster, rules);
      if (refusal) verdict = `${WITHOUT}: .doug-texts/texts.json refused: ${refusal}`;
      else {
        const target = join(out, "doug-team-texts.json");
        writeFileSync(target, raw);
        chmodSync(target, 0o644);
        carried = true;
        verdict = "doug team: this image carries its texts";
      }
    }
  } catch (error) {
    // A system error's code only: no path of the file's content can come with it.
    verdict = `${WITHOUT}: .doug-texts/texts.json could not be read (${(error as { code?: string }).code ?? "error"})`;
  }
  rmSync(input, { recursive: true, force: true });
  const status = join(out, "doug-team-texts.status");
  writeFileSync(status, `${verdict}\n`);
  chmodSync(status, 0o644);
  return { carried, verdict };
}

if (import.meta.main) {
  const [input, out] = process.argv.slice(2);
  if (input === "--check") {
    const refusal = refusalOf(await Bun.stdin.text());
    console.log(refusal ? `refused: ${refusal}` : "accepted");
    process.exit(refusal ? 3 : 0);
  }
  if (!input || !out) {
    console.error("usage: bun packages/engine/scripts/doug-team-image.ts <in> <out> | --check");
    process.exit(2);
  }
  console.log(takeTexts(input, out).verdict);
}
