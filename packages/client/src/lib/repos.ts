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
export const ownerOf = (entry: string) => entry.split("/")[0] ?? "";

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

/**
 * Whether an entry still exists in what the organization's GitHub reaches.
 * Unknown (listing not loaded, or GitHub not connected): true.
 */
export function repoExists(listing: GitHubRepositories | undefined, entry: string) {
  if (!listing?.connected) return true;
  const owner = ownerOf(entry).toLowerCase();
  const account = listing.accounts.find((a) => a.login.toLowerCase() === owner);
  if (!account) return false;
  return isAccount(entry) || account.repositories.some((r) => r.fullName.toLowerCase() === entry.toLowerCase());
}

/** What "merge without asking" picks from: the repositories GitHub reaches that the agent may use (`reach`, empty: all). */
export function mergeChoices(listing: GitHubRepositories | undefined, reach: string[]): string[] {
  const accounts = listing?.accounts;
  if (!accounts?.length) return [];
  const out: string[] = [];
  if (reach.length === 0) {
    for (const a of accounts) {
      for (const r of a.repositories) out.push(r.fullName);
    }
    return out;
  }
  const exact = new Set<string>();
  const owners = new Set<string>();
  for (const e of reach) {
    const low = e.toLowerCase();
    exact.add(low);
    if (low.endsWith("/*")) owners.add(low.slice(0, -2));
  }
  for (const a of accounts) {
    for (const r of a.repositories) {
      const low = r.fullName.toLowerCase();
      if (exact.has(low) || owners.has(ownerOf(low))) out.push(r.fullName);
    }
  }
  return out;
}

/** Whether the list covers a repository (itself, or its whole account). */
export const covers = (list: string[], fullName: string) => {
  const f = fullName.toLowerCase();
  const wildcard = `${ownerOf(f)}/*`;
  for (const e of list) {
    const low = e.toLowerCase();
    if (low === f || low === wildcard) return true;
  }
  return false;
};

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
  const pickedExact = new Set<string>();
  const pickedOwners = new Set<string>();
  for (const p of picked.list) {
    const low = p.toLowerCase();
    pickedExact.add(low);
    if (isAccount(p)) pickedOwners.add(ownerOf(low));
  }
  const kept: string[] = [];
  const keptSet = new Set<string>();
  for (const e of old) {
    const low = e.toLowerCase();
    if ((pickedExact.has(low) || !exists(e)) && (isAccount(e) || !pickedOwners.has(ownerOf(low)))) {
      kept.push(e);
      keptSet.add(low);
    }
  }
  for (const p of picked.list) {
    if (!keptSet.has(p.toLowerCase())) kept.push(p);
  }
  return { mode: "some", list: kept };
}

/** Puts an entry first (where the agent starts). */
export const makeFirst = (list: string[], entry: string) => [entry, ...list.filter((e) => e !== entry)];
