import { describe, expect, test } from "bun:test";
import { HELP_PAGES, type HelpSlug } from "../src/help";
import { helpEn } from "../src/help/pages.en";
import { helpPtBR } from "../src/help/pages.pt-BR";
import { en, ptBR } from "../src/index";
import { bannedIn, SELFHOST_BANNED } from "./edition-words";
import { leaves } from "./leaves";
import { type Locale, misplaced, staleLines } from "./setups";

const strings = (tree: unknown) => leaves(tree).filter((leaf): leaf is [string, string] => typeof leaf[1] === "string");

/** A help page's lines keyed by its edition, so the page's edition gates them: `help.<edition>.<slug>.<path>`. */
const helpLines = (tree: unknown) =>
  strings(tree).map(([key, text]): [string, string] => {
    const edition = HELP_PAGES[key.split(".")[0] as HelpSlug];
    return [`help.${edition === "both" ? "any" : edition}.${key}`, text];
  });

const TREES: Record<Locale, [string, string][]> = {
  en: [...strings(en), ...helpLines(helpEn)],
  "pt-BR": [...strings(ptBR), ...helpLines(helpPtBR)],
};

describe("words true in every setup", () => {
  for (const locale of ["en", "pt-BR"] as const) {
    test(`${locale}: a phrase true only somewhere sits in a key shown only there`, () => {
      expect(misplaced(TREES[locale], locale)).toEqual([]);
    });

    test(`${locale}: nobody says the cloud, the help pages included`, () => {
      expect(TREES[locale].filter(([, text]) => bannedIn(text, SELFHOST_BANNED).length > 0)).toEqual([]);
    });
  }

  test("every line of the registry still names a key", () => {
    const keys = [...TREES.en, ...TREES["pt-BR"]].map(([key]) => key);
    expect(staleLines(keys, "")).toEqual([]);
  });
});
