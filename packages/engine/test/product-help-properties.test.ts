import { expect, test } from "bun:test";
import { brandName, setClientProductName } from "@dougbot/i18n/brand";
import { HELP, type HelpDocument } from "@dougbot/i18n/help";
import { productHelp } from "../src/product-help";

const words = ["alpha", "alphabet", "beta", "béta", "東京", "𐐀𐐁", "𐐀𐐂", "omega"];
const prefixes = ["al", "alphab", "be", "bé", "東京", "𐐀", "𐐀𐐁", "om", "missing"];

// Independent reference for synthetic bilingual pages. Count a prefix once per
// section even if it matches several words, or both the body and the heading.
function expected(docs: HelpDocument[], query: string[]) {
  const rows = docs.flatMap((doc) =>
    doc.sections.map(({ id, heading, blocks }) => ({
      id,
      label: `## ${doc.title} › ${heading}`,
      heading: [doc.title, heading],
      body: blocks.join(" ").split(" "),
      score: 0,
    })),
  );
  for (const prefix of new Set(query)) {
    const matches = (word: string) => word.startsWith(prefix);
    const factors = rows.map((row) => (row.heading.some(matches) ? 2 : row.body.some(matches) ? 1 : 0));
    const weight = 1 + Math.log((rows.length + 1) / (1 + factors.filter(Boolean).length));
    rows.forEach((row, i) => {
      row.score += weight * (factors[i] ?? 0);
    });
  }
  const matches = rows.filter((row) => row.score > 0);
  return [...new Set(matches.map((row) => row.id))]
    .map((id) => matches.filter((row) => row.id === id).reduce((a, b) => (a.score >= b.score ? a : b)))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((row) => row.label);
}

test("all prefix pairs preserve rarity, heading precedence, ties and English fallback", () => {
  const { memory: en } = HELP.en;
  const { memory: pt } = HELP["pt-BR"];
  const page = (offset: number): HelpDocument => ({
    title: offset ? "local" : "english",
    summary: "",
    sections: words.map((word, i) => ({
      id: String(i),
      heading: words[(i + offset) % words.length] ?? "",
      blocks: [`${word} ${word} ${words[(2 * i + offset) % words.length]}`],
    })),
  });
  try {
    HELP.en.memory = page(0);
    for (const shift of [1, 2, 3, 4]) {
      HELP["pt-BR"].memory = page(shift);
      for (const a of prefixes)
        for (const b of prefixes) {
          const answer = productHelp(`${a} ${b} ${a}!`, "pt-BR", "cloud", "memory");
          const headings: string[] = answer.match(/^## .+$/gm) ?? [];
          expect(headings).toEqual(expected([HELP["pt-BR"].memory, HELP.en.memory], [a, b]));
        }
    }
  } finally {
    HELP.en.memory = en;
    HELP["pt-BR"].memory = pt;
  }
});

test("changing the product name replaces both the indexed terms and returned text", () => {
  const prior = brandName();
  try {
    let last = "missingbrand";
    for (const name of ["samplecafe", "samplebakery", "samplecafe"]) {
      setClientProductName(name);
      const query = (word: string) => productHelp(word, "en", "selfhost", "run-on-your-computer");
      expect(query(name)).toStartWith(`## Run ${name} on your computer`);
      expect(query(last)).toStartWith("Nothing in the help pages");
      last = name;
    }
  } finally {
    setClientProductName(prior);
  }
});
