import type { TFunction } from "i18next";
import type { GitHubRepositories } from "../api/types";
import { joinNames } from "./format";

/*
 * An agent's GitHub repositories:
 * "Todos" (no list) or "Só alguns" (an ordered list of `owner/name` and
 * `owner/*`, a whole account). The first is where the agent starts when
 * nobody names a repository.
 */

export interface RepoChoice {
  mode: "all" | "some";
  list: string[];
}

export const ALL_REPOS: RepoChoice = { mode: "all", list: [] };

/** What the server says (empty = every repository) as a choice. */
export const repoChoiceOf = (list: string[]): RepoChoice => (list.length ? { mode: "some", list } : ALL_REPOS);

/** What the server takes. */
export const repoListOf = (c: RepoChoice) => (c.mode === "all" ? [] : c.list);

/** Same mode and the same list in the same order (the order says where it starts). */
export const sameRepoChoice = (a: RepoChoice, b: RepoChoice) =>
  a.mode === b.mode && (a.mode === "all" || a.list.join("\n") === b.list.join("\n"));

export const isAccount = (entry: string) => entry.endsWith("/*");
export function ownerOf(entry: string) {
  const slash = entry.indexOf("/");
  return slash < 0 ? entry : entry.slice(0, slash);
}

/** "acme/loja", or "Toda a conta acme". */
export const repoName = (t: TFunction, entry: string) =>
  isAccount(entry) ? t("repos.wholeAccount", { owner: ownerOf(entry) }) : entry;

/** "Todos os repositórios", "acme/loja e acme/api", "Nenhum repositório". */
export function reposText(t: TFunction, c: RepoChoice) {
  if (c.mode === "all") return t("repos.all");
  if (c.list.length === 0) return t("repos.none");
  return joinNames(
    c.list.map((e) => repoName(t, e)),
    t,
  );
}

/** One snapshot for all rows. Unknown (not loaded or disconnected) still counts as present. */
export function repoLookup(listing: GitHubRepositories | undefined) {
  if (!listing?.connected) return () => true;
  const accounts = new Map<string, Set<string>>();
  for (const account of listing.accounts) {
    const owner = account.login.toLowerCase();
    if (!accounts.has(owner)) accounts.set(owner, new Set(account.repositories.map((r) => r.fullName.toLowerCase())));
  }
  return (entry: string) => {
    const repos = accounts.get(ownerOf(entry).toLowerCase());
    return !!repos && (isAccount(entry) || repos.has(entry.toLowerCase()));
  };
}

export const repoExists = (listing: GitHubRepositories | undefined, entry: string) => repoLookup(listing)(entry);

const folded = (entries: string[]) => new Set(entries.map((name) => name.toLowerCase()));

/** An empty pick checks no rows. A saved empty reach, on the other hand, allows all repositories. */
export function repoCoverage(list: string[]) {
  const picked = folded(list);
  if (!list.some(isAccount)) return (name: string) => picked.has(name.toLowerCase());
  return (name: string) => {
    const full = name.toLowerCase();
    return picked.has(full) || picked.has(`${ownerOf(full)}/*`);
  };
}

export const covers = (list: string[], fullName: string) => repoCoverage(list)(fullName);

/** The repositories GitHub reaches that the agent may use, in listing order. */
export function mergeChoices(listing: GitHubRepositories | undefined, reach: string[]) {
  const allowed = reach.length ? repoCoverage(reach) : null;
  const choices: string[] = [];
  for (const account of listing?.accounts ?? [])
    for (const { fullName } of account.repositories) if (!allowed || allowed(fullName)) choices.push(fullName);
  return choices;
}

/** The picker's list after checking or unchecking one entry (a whole account takes its repositories' place). */
export function toggleRepo(list: string[], entry: string, on: boolean): string[] {
  const without = list.filter((e) => e.toLowerCase() !== entry.toLowerCase());
  if (!on) return without;
  if (isAccount(entry)) {
    const owner = ownerOf(entry).toLowerCase();
    return [...without.filter((e) => ownerOf(e).toLowerCase() !== owner), entry];
  }
  return [...without, entry];
}

/**
 * The draft after "Usar estes": what was there and is still picked keeps its
 * place (the first stays first); entries that no longer exist stay until
 * someone removes them; new ones go at the end.
 */
export function applyPick(old: string[], picked: RepoChoice, exists: (entry: string) => boolean): RepoChoice {
  if (picked.mode === "all") return ALL_REPOS;
  const selected = folded(picked.list);
  const accounts = folded(picked.list.filter(isAccount).map(ownerOf));
  const kept = old.filter(
    (e) => (selected.has(e.toLowerCase()) || !exists(e)) && (isAccount(e) || !accounts.has(ownerOf(e).toLowerCase())),
  );
  const retained = folded(kept);
  const added = picked.list.filter((p) => !retained.has(p.toLowerCase()));
  return { mode: "some", list: [...kept, ...added] };
}

/** Puts an entry first (where the agent starts). */
export const makeFirst = (list: string[], entry: string) => [entry, ...list.filter((e) => e !== entry)];
