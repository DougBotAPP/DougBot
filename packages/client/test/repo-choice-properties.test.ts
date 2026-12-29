import { expect, test } from "bun:test";
import { resources } from "@dougbot/i18n";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { array, bool, forAll, pick, record } from "@dougbot/ui/testing/property";
import i18next from "i18next";
import type { GitHubRepositories } from "../src/api/types";
import { ALL_REPOS, applyPick, mergeChoices, repoCoverage, repoLookup, reposText } from "../src/lib/repos";

const names = ["Acme/a-b", "ACME/a.b", "acme/a_b", "Other/app", "Acme2/a-b", "__proto__/constructor"];
const entries = [...names, ...names.map((n) => n.toUpperCase()), "Acme/*", "acme/*", "other/*", "gone/*", "gone/app"];
const list = array(pick(entries));
const catalog = array(
  record({ login: pick(["Acme", "acme", "Acme2", "Other", "__proto__"]), repos: array(pick(names)) }),
);
const lower = (s: string) => s.toLowerCase();
const owner = (s: string) => lower(s).split("/")[0];

test("indexed membership matches the first account, preserving casing, duplicates and order across picks", () => {
  forAll(
    record({ catalog, connected: bool, truncated: bool, old: list, selected: list }),
    ({ catalog, connected, truncated, old, selected }) => {
      const listing: GitHubRepositories = {
        connected,
        truncated,
        accounts: catalog.map(({ login, repos }) => ({
          login,
          type: "Organization",
          repositories: repos.map((fullName) => ({
            fullName,
            owner: login,
            name: fullName.split("/")[1] ?? "",
            private: true,
            updatedAt: null,
          })),
        })),
      };
      const exists = repoLookup(listing);
      const matches = repoCoverage(selected);
      const present = (s: string) => {
        const account = catalog.find((c) => lower(c.login) === owner(s));
        return !connected || (!!account && (s.endsWith("/*") || account.repos.map(lower).includes(lower(s))));
      };
      const allows = (s: string) => selected.some((e) => lower(e) === lower(s) || lower(e) === `${owner(s)}/*`);
      expect(entries.map(exists)).toEqual(entries.map(present));
      expect(entries.map(matches)).toEqual(entries.map(allows));
      const reachable = catalog.flatMap((c) => c.repos).filter((s) => !selected.length || allows(s));
      expect(mergeChoices(listing, selected)).toEqual(reachable);
      const kept = old.filter(
        (e) =>
          (e.endsWith("/*") || !selected.some((s) => lower(s) === `${owner(e)}/*`)) &&
          (!present(e) || selected.map(lower).includes(lower(e))),
      );
      const added = selected.filter((s) => !kept.map(lower).includes(lower(s)));
      expect(applyPick(old, { mode: "some", list: selected }, exists)).toEqual({
        mode: "some",
        list: [...kept, ...added],
      });
      expect(applyPick(old, { mode: "all", list: selected }, exists)).toEqual(ALL_REPOS);
    },
    { runs: 1000 },
  );
});

// 914f703d0e. Account names and repository names stay in the chosen order in each language.
test("repository lists use the reader's conjunctions and keep whole-account labels", () => {
  for (const lng of LOCALE_CODES) {
    const instance = i18next.createInstance();
    void instance.init({ lng, resources, initAsync: false, fallbackLng: false, interpolation: { escapeValue: false } });
    const t = instance.t;
    forAll(
      list,
      (values) => {
        const labels = values.map((e) => (e.endsWith("/*") ? t("repos.wholeAccount", { owner: e.slice(0, -2) }) : e));
        expect(reposText(t, { mode: "some", list: values })).toBe(
          labels.length ? t("format.list", { names: labels }) : t("repos.none"),
        );
      },
      { runs: 24 },
    );
  }
});
