import type { VideoReviewSummary } from "./types";

/**
 * Revisão's tabs, by who made the work (docs/adr/doug-0015-team-work-review.md), the same on the web and the phone:
 * "Agentes" (what an agent sent) and "Equipe" (what a person of the team sent, filtered by person), and, for whoever
 * sent work themselves, "Meus ajustes" (the changes asked of them). What it is (a video or a design piece) is a filter
 * inside a tab, not a tab of its own. Pure rules: no React here.
 */

export type ReviewWho = "mine" | "agents" | "team";

interface Row {
  status: string;
  medium: "video" | "design";
  sender?: { id: string; name: string } | null;
}

/** Who made it: a person of the team when one sent it, else an agent. */
export const madeBy = (r: Pick<Row, "sender">): "agents" | "team" => (r.sender ? "team" : "agents");

export interface ReviewTab {
  key: ReviewWho;
  /** How many wait: to review, or for "mine" to change. */
  waiting: number;
}

/** The tabs this person sees: "Meus ajustes" only once they sent work themselves; Agentes and Equipe always. */
export function reviewTabsByWho(reviews: readonly Row[], meId: string): ReviewTab[] {
  let mineCount = 0;
  let mineWaiting = 0;
  let agentsWaiting = 0;
  let teamWaiting = 0;
  for (let i = 0; i < reviews.length; i++) {
    const r = reviews[i] as Row;
    if (r.sender) {
      if (r.sender.id === meId) {
        mineCount++;
        if (r.status === "changes") mineWaiting++;
      }
      if (r.status === "in_review") teamWaiting++;
    } else if (r.status === "in_review") {
      agentsWaiting++;
    }
  }
  return mineCount > 0
    ? [
        { key: "mine", waiting: mineWaiting },
        { key: "agents", waiting: agentsWaiting },
        { key: "team", waiting: teamWaiting },
      ]
    : [
        { key: "agents", waiting: agentsWaiting },
        { key: "team", waiting: teamWaiting },
      ];
}

/**
 * The tab it opens on: "Meus ajustes" while changes wait on them, else the one with work waiting (the agents' first
 * when both have), else Agentes.
 */
export function firstTab(tabs: readonly ReviewTab[]): ReviewWho {
  let mine = 0;
  let agents = 0;
  let team = 0;
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i] as ReviewTab;
    if (tab.key === "mine") mine = tab.waiting;
    else if (tab.key === "agents") agents = tab.waiting;
    else if (tab.key === "team") team = tab.waiting;
  }
  if (mine > 0) return "mine";
  if (agents === 0 && team > 0) return "team";
  return "agents";
}

/** The people who sent work, for Equipe's filter (the person looking at it aside), with how many of theirs wait. */
export function teamPeople(reviews: readonly Row[], meId: string): { id: string; name: string; waiting: number }[] {
  const people = new Map<string, { id: string; name: string; waiting: number }>();
  for (let i = 0; i < reviews.length; i++) {
    const r = reviews[i] as Row;
    if (!r.sender || r.sender.id === meId) continue;
    const existing = people.get(r.sender.id);
    if (existing) {
      if (r.status === "in_review") existing.waiting += 1;
    } else {
      people.set(r.sender.id, {
        id: r.sender.id,
        name: r.sender.name,
        waiting: r.status === "in_review" ? 1 : 0,
      });
    }
  }
  return [...people.values()];
}

export interface ReviewFilter {
  who: ReviewWho;
  /** Equipe: one person's work, or everyone's (null). */
  person: string | null;
  medium: "all" | "video" | "design";
  /** "open": what waits (to review, or for "mine" to change); "all": everything. */
  status: "open" | "all";
}

/** The rows a tab and its filters show, in the list's order. */
export function filterReviews<R extends Row>(reviews: readonly R[], filter: ReviewFilter, meId: string): R[] {
  const out: R[] = [];
  const { who, person, medium, status } = filter;
  const checkPerson = who === "team" && person !== null;
  const openOnly = status !== "all";
  const openStatus = who === "mine" ? "changes" : "in_review";
  for (let i = 0; i < reviews.length; i++) {
    const r = reviews[i] as R;
    if (who === "mine" ? r.sender?.id !== meId : madeBy(r) !== who) continue;
    if (checkPerson && r.sender?.id !== person) continue;
    if (medium !== "all" && r.medium !== medium) continue;
    if (openOnly && r.status !== openStatus) continue;
    out.push(r);
  }
  return out;
}

/** Whether a tab holds both kinds of work, so its Vídeos/Peças filter is worth showing. */
export function mixedIn(reviews: readonly Row[], who: ReviewWho, meId: string): boolean {
  let seen: "video" | "design" | null = null;
  for (let i = 0; i < reviews.length; i++) {
    const r = reviews[i] as Row;
    if (who === "mine" ? r.sender?.id !== meId : madeBy(r) !== who) continue;
    if (seen === null) seen = r.medium;
    else if (seen !== r.medium) return true;
  }
  return false;
}

/**
 * The rows in one folder per client, in the order each client first shows up (the list's order is by recency, so the
 * client with the newest piece comes first); work with no client goes to the last folder, `client` empty.
 */
export function foldersByClient<R extends { client?: string | null }>(
  rows: readonly R[],
): { client: string; rows: R[] }[] {
  const folders = new Map<string, R[]>();
  for (const r of rows) {
    const name = (r.client ?? "").trim();
    const list = folders.get(name);
    if (list) list.push(r);
    else folders.set(name, [r]);
  }
  const named = [...folders].filter(([name]) => name !== "").map(([client, list]) => ({ client, rows: list }));
  const none = folders.get("");
  return none ? [...named, { client: "", rows: none }] : named;
}

export type ReviewFeedFilter = "all" | "video" | "design" | "approved" | "changes" | "dismissed";

/** The shared queue is for other people's work. The history also holds adjustments on work I sent. */
export function reviewFeedRows<R extends Pick<VideoReviewSummary, "sender" | "status" | "medium" | "dismissed">>(
  rows: readonly R[],
  meId: string,
  filter: ReviewFeedFilter,
  history: boolean,
): R[] {
  return rows.filter((r) => {
    if (!history)
      return (
        r.status === "in_review" && r.sender?.id !== meId && !r.dismissed && (filter === "all" || filter === r.medium)
      );
    const state = r.status === "in_review" && r.dismissed ? "dismissed" : r.status;
    return state !== "archived" && state !== "in_review" && (filter === "all" || filter === state);
  });
}
