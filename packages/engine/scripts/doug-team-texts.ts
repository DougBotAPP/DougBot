/**
 * `bun run doug-team:texts <folder> [out.json]` (docs/adr/doug-0063-protected-house-material.md §5): the Doug team's
 * texts, from a folder laid out as the material (`agents/<handle>.md`, `skills/<slug>/SKILL.md`, kept in a private
 * repository), as the JSON bundle `DOUG_TEAM_TEXTS` reads (`{ agents, skills }`). Run where the texts are, never into
 * this repository.
 */
import { writeFileSync } from "node:fs";
import { textsOfFolder } from "../src/doug-team/texts-load";
import { gatesOnWhoAsks } from "../src/who-gives-work";

const [dir, out] = process.argv.slice(2);
if (!dir) {
  console.error("usage: bun run doug-team:texts <folder> [out.json]");
  process.exit(1);
}
const texts = textsOfFolder(dir);
// No text of the house turns away whoever asks (docs/adr/doug-0215-whoever-asks-is-heard.md).
const gates = [...Object.entries(texts.agents), ...Object.entries(texts.skills)].flatMap(([name, body]) =>
  gatesOnWhoAsks(body).map((line) => `${name}: ${line}`),
);
if (gates.length > 0) {
  console.error(
    `These lines refuse a request for who sent it; every agent takes work from anyone:\n${gates.join("\n")}`,
  );
  process.exit(1);
}
const json = `${JSON.stringify(texts, null, 2)}\n`;
if (out) {
  writeFileSync(out, json);
  console.log(`wrote ${out}: ${Object.keys(texts.agents).length} agents, ${Object.keys(texts.skills).length} skills`);
} else process.stdout.write(json);
