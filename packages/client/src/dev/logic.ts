import type { Mission } from "../api/types";
import { type PatchLine, parsePatch } from "../lib/artifacts";
import { type CodeToken, codeHighlighter } from "../lib/code";
import { isOpenMission, waitingParts } from "../lib/missions";
import type { DevChanges, DevCheck, DevLocalProject, DevPull, DevReview } from "./types";

/**
 * The DEV area's rules, with no screen in them (docs/adr/doug-0217-dev-area.md): how missions sit under their
 * projects, the one thing to do next on a branch, and a patch as files with the numbers a person may drag.
 */

// ── The list ─────────────────────────────────────────────────────────────────

export interface DevProject {
  id: string;
  /** Null: work in the agent's own folder, of no project. */
  name: string | null;
  missions: Mission[];
}

const lastPart = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .at(-1) ?? "";

/** A folder of the computer itself, written in full, and not one in the agent's (docs/adr/doug-0220-local-folder-and-cli.md). */
export const isLocalFolder = (dir: string | null | undefined): dir is string =>
  Boolean(dir && /^(\/|[A-Za-z]:[\\/])/.test(dir));

/** `owner/name` when GitHub said it, else the project's folder. One folder on two computers is one project. */
export function projectOf(m: Pick<Mission, "repo" | "repoDir">): { id: string; name: string | null } {
  if (m.repo) return { id: lastPart(m.repo).toLowerCase(), name: lastPart(m.repo) };
  const folder = lastPart(m.repoDir ?? "");
  return { id: folder.toLowerCase(), name: folder || null };
}

/** Missions under their projects, in the order the server gave them (most recently changed first). */
export function devProjects(missions: readonly Mission[]): DevProject[] {
  const byId = new Map<string, DevProject>();
  for (const m of missions) {
    const p = projectOf(m);
    const at = byId.get(p.id);
    if (at) at.missions.push(m);
    else byId.set(p.id, { ...p, missions: [m] });
  }
  return [...byId.values()];
}

/** A project a request can be about: who worked on it last, and where each of them has it. */
export interface DevPick {
  id: string;
  name: string;
  agentId: string;
  /** Each agent's own folder of it, good only on the computer it was seen on. */
  folders: { agentId: string; machineId: string | null; folder: string }[];
  /** The person's own folder it is in, in full: the same for whoever leads. */
  local?: string;
}

const localId = (path: string) => `folder:${path.toLowerCase()}`;

export function devPicks(missions: readonly Mission[]): DevPick[] {
  const byId = new Map<string, DevPick>();
  for (const m of missions) {
    // The same project from GitHub and in the person's folder are two places to work in.
    if (isLocalFolder(m.repoDir)) {
      const id = localId(m.repoDir);
      if (!byId.has(id)) {
        byId.set(id, { id, name: lastPart(m.repoDir), agentId: m.agentId, folders: [], local: m.repoDir });
      }
      continue;
    }
    const { id, name } = projectOf(m);
    if (!name) continue;
    const pick = byId.get(id) ?? { id, name: m.repo ?? name, agentId: m.agentId, folders: [] };
    byId.set(id, pick);
    if (m.repo) pick.name = m.repo;
    if (m.repoDir && !pick.folders.some((f) => f.agentId === m.agentId)) {
      pick.folders.push({ agentId: m.agentId, machineId: m.machine?.id ?? null, folder: m.repoDir });
    }
  }
  return [...byId.values()];
}

/** The list has a search, so it holds what a workspace has; past this, the name goes with the request. */
const REPOS_OFFERED = 100;

/**
 * What GitHub reaches that no request has touched yet, the last worked on first: the first request of a workspace has
 * a project to name too.
 */
export function devRepoPicks(
  picks: readonly DevPick[],
  repos: readonly { fullName: string; updatedAt: string | null }[],
): DevPick[] {
  const known = new Set(picks.flatMap((p) => [p.id, p.name.toLowerCase()]));
  return repos
    .filter((r) => !known.has(r.fullName.toLowerCase()) && !known.has(lastPart(r.fullName).toLowerCase()))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, REPOS_OFFERED)
    .map((r) => ({ id: r.fullName.toLowerCase(), name: r.fullName, agentId: "", folders: [] }));
}

/** The projects in the computer's allowed folders that no request has touched yet. */
export function devFolderPicks(picks: readonly DevPick[], projects: readonly DevLocalProject[]): DevPick[] {
  const known = new Set(picks.map((p) => p.id));
  return projects.flatMap((p) => {
    const id = localId(p.path);
    return known.has(id) ? [] : [{ id, name: p.name, agentId: "", folders: [], local: p.path }];
  });
}

/** "A folder of the computer": how to allow one, where the project's folder would be. */
export const ANOTHER_FOLDER = "folder";

/** How many colleagues a request takes besides who leads (mirror of the engine's `DEV_TEAM_MAX`). */
export const DEV_TEAM_MAX = 5;

/** "Another project": the request names none of the ones known here. */
export const OTHER_PROJECT = "other";

/**
 * How a project goes with a request: its folder where this lead already has it on this computer, the repository where
 * GitHub knows it (it comes to the lead's own place for it before the plan), else only its name, said in the goal.
 */
export function devPlaceOf(
  project: DevPick | undefined,
  lead: { id: string; machineId: string | null | undefined },
): { repo: string } | { folder: string } | { named: string } | null {
  if (!project) return null;
  if (project.local) return { folder: project.local };
  const folder = project.folders.find((f) => f.agentId === lead.id && f.machineId === lead.machineId)?.folder;
  const repo = /^[^/\s]+\/[^/\s]+$/.test(project.name) ? project.name : null;
  if (repo && (!folder || folder.toLowerCase() === `repos/${repo.toLowerCase()}`)) return { repo };
  return folder ? { folder } : { named: project.name };
}

export type DevWord =
  | "plan"
  | "needsYou"
  | "working"
  | "preparing"
  | "paused"
  | "failed"
  | "checking"
  | "ready"
  | "conflict"
  | "behind"
  | "blocked"
  | "open"
  | "draft"
  | "merged"
  | "noPull"
  | "done"
  | "canceled";

/** The one word beside a mission: what a person has to do with it first. */
export function devWord(m: Mission): DevWord {
  if (m.status === "canceled") return "canceled";
  if (m.pull?.state === "merged") return "merged";
  if (m.status === "done") return "done";
  // Proposed with no plan yet: the agent is still reading the project to write it.
  if (m.status === "proposed") return m.plan.total > 0 ? "plan" : "working";
  if (waitingParts(m).length > 0) return "needsYou";
  if (m.worktreeState === "preparing") return "preparing";
  if (m.runningTasks > 0) return "working";
  if (m.status === "paused") return "paused";
  if (m.pull?.state === "open") {
    // The order of `devStep`: the list, the head and the panel's button never say two things of one pull request.
    const { checks, draft, merge } = m.pull;
    if (merge === "conflict") return "conflict";
    if (checks === "failed") return "failed";
    if (checks === "running" || merge === "checking") return "checking";
    if (draft) return "draft";
    if (merge === "behind" || merge === "blocked") return merge;
    return checks === "passed" || merge === "ready" ? "ready" : "open";
  }
  return "noPull";
}

/** The mission with its pull request as GitHub says it now, over what the lists last kept of it. */
export function withPull(m: Mission, gh: DevPull | null | undefined): Mission {
  if (gh?.state !== "ready") return m;
  const p = gh.pull;
  if (!p) return m.pull ? { ...m, pull: null } : m;
  const some = (is: (c: DevCheck) => boolean) => gh.checks.some(is);
  const checks = some((c) => c.status === "failed")
    ? "failed"
    : some(moving)
      ? "running"
      : gh.checks.length > 0
        ? "passed"
        : "none";
  const { number, title, url, state, draft, merge } = p;
  return { ...m, pull: { number, title, url, state, draft, checks, merge } };
}

/** What waits for this person: a decision, a plan to start, a pull request to merge or one something holds back. */
export const DEV_FOR_ME: readonly DevWord[] = ["needsYou", "plan", "ready", "failed", "conflict", "behind"];

export function devForMe(missions: readonly Mission[]): { mission: Mission; word: DevWord }[] {
  return missions.flatMap((mission) => {
    const word = devWord(mission);
    return mission.canAct && isOpenMission(mission) && DEV_FOR_ME.includes(word) ? [{ mission, word }] : [];
  });
}

/** The mission shown with none chosen: the first that waits for me, else the latest. */
export function firstMission(missions: readonly Mission[]): Mission | null {
  return devForMe(missions)[0]?.mission ?? missions[0] ?? null;
}

// ── The branch ───────────────────────────────────────────────────────────────

export type DevStep =
  /** The agent writes in the folder: nothing is pressed meanwhile. */
  | { kind: "busy" }
  | { kind: "commit"; files: number; push: boolean }
  | { kind: "push"; commits: number }
  | { kind: "open" }
  | { kind: "checking"; done: number; total: number }
  | { kind: "failed"; check: DevCheck }
  | { kind: "conflict" }
  | { kind: "behind" }
  | { kind: "blocked" }
  | { kind: "draft" }
  | { kind: "merge" }
  | { kind: "merged" }
  | { kind: "nothing" };

const moving = (c: Pick<DevCheck, "status">) => c.status === "queued" || c.status === "running";

/** GitHub is still at it: checks, a preview being built, or whether it can be merged. */
export function pullSettling(p: DevPull | null | undefined): boolean {
  if (!p || (p.pull && p.pull.state !== "open")) return false;
  return p.pull?.merge === "checking" || p.checks.some(moving) || p.previews.some((v) => v.state === "building");
}

/**
 * The one thing to do next, from the folder to main: save what isn't saved, send it, open the pull request, see it
 * through its checks, merge. What GitHub lacks always comes before what it says of an older commit.
 */
export function devStep(folder: DevChanges | null | undefined, gh: DevPull | null | undefined): DevStep {
  const pull = gh?.pull ?? null;
  if (pull?.state === "merged" && !folder?.changes?.files.some((f) => f.loose)) return { kind: "merged" };
  if (folder?.busy) return { kind: "busy" };
  const changes = folder?.changes ?? null;
  const loose = changes?.files.filter((f) => f.loose).length ?? 0;
  const onGitHub = gh?.state === "ready";
  if (loose > 0) return { kind: "commit", files: loose, push: onGitHub && gh.can.push };
  // Only what GitHub lacks: a branch someone else moved further holds this folder's commits already.
  const onIt = onGitHub ? gh.remoteCommits : null;
  const unsent = !changes
    ? 0
    : onIt
      ? changes.commits.filter((c) => !onIt.includes(c.sha)).length
      : changes.head !== gh?.remoteSha
        ? changes.commits.length
        : 0;
  if (onGitHub && unsent > 0 && pull?.state === "open") return { kind: "push", commits: unsent };
  if (!onGitHub) return { kind: "nothing" };
  if (!pull || pull.state === "closed") {
    return (changes?.commits.length ?? 0) > 0 || (!changes && gh.remoteSha) ? { kind: "open" } : { kind: "nothing" };
  }
  if (pull.merge === "conflict") return { kind: "conflict" };
  const failed = gh.checks.find((c) => c.status === "failed");
  if (failed) return { kind: "failed", check: failed };
  if (gh.checks.some(moving) || pull.merge === "checking") {
    return { kind: "checking", done: gh.checks.filter((c) => !moving(c)).length, total: gh.checks.length };
  }
  if (pull.draft) return { kind: "draft" };
  if (pull.merge === "behind") return { kind: "behind" };
  return { kind: pull.merge === "blocked" ? "blocked" : "merge" };
}

/**
 * A project in the person's own folder: whether the work can go into it now (`branch`: what they have checked out
 * there), or is there already. Null: not one, nothing to bring, or the agent is still writing.
 */
export function devLanding(
  m: Pick<Mission, "repoDir" | "branch" | "status">,
  folder: DevChanges | null | undefined,
): { kind: "land" | "landed"; branch: string } | null {
  if (!isLocalFolder(m.repoDir) || !folder || folder.busy) return null;
  // The mission ended and its copy is gone: its branch is still in the project.
  if (folder.state === "removed") return m.branch && m.status === "done" ? { kind: "land", branch: "" } : null;
  const c = folder.changes;
  if (!c?.project || (c.files.length === 0 && c.commits.length === 0)) return null;
  const { branch, landed } = c.project;
  return { kind: landed && !c.files.some((f) => f.loose) ? "landed" : "land", branch };
}

const CHECK_ORDER: readonly DevCheck["status"][] = ["failed", "running", "queued", "canceled", "passed", "skipped"];

/** What asks for someone first, then what is still on its way, then the rest; GitHub's order within each. */
export const checksInOrder = (checks: readonly DevCheck[]): DevCheck[] =>
  [...checks].sort((a, b) => CHECK_ORDER.indexOf(a.status) - CHECK_ORDER.indexOf(b.status));

/** Who asked for changes and hasn't come back with another word since: merging goes over them. */
export function askedChanges(reviews: readonly DevReview[]): string[] {
  const last = new Map<string, DevReview["state"]>();
  for (const r of [...reviews].sort((a, b) => a.at.localeCompare(b.at))) {
    // A plain comment takes nothing back.
    if (r.state !== "commented") last.set(r.login, r.state);
  }
  return [...last].flatMap(([login, state]) => (state === "changes_requested" ? [login] : []));
}

/** Changes with the folder's files, whatever was read: the patch is asked again only when this moves. */
export const changesStamp = (c: DevChanges | null | undefined): string =>
  c?.changes
    ? `${c.changes.head}:${c.changes.files.map((f) => `${f.path}${f.additions}-${f.deletions}${f.loose ? "*" : ""}`).join("|")}`
    : "";

// ── The patch ────────────────────────────────────────────────────────────────

export interface DevPatchFile {
  path: string;
  /** The folder it is in, without the name. */
  dir: string;
  name: string;
  lines: PatchLine[];
  added: number;
  removed: number;
  /** A binary file, or one whose content the patch leaves out. */
  binary: boolean;
  /** What happened to the file itself; null: only its lines changed. */
  fate: "added" | "deleted" | "renamed" | null;
  /** Its path before it was renamed. */
  from: string | null;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const CRLF_RE = /\r\n?/g;
const HEADER_TAB_RE = /\t.*$/;
const AB_PREFIX_RE = /^[ab]\//;
const DIFF_GIT_B_RE = /^diff --git .+ ("?b\/.+)$/m;

const isOctalDigit = (code: number) => code >= 48 && code <= 55;

/** A path as git writes it in a header: quoted when it has odd characters, after its `a/` or `b/`. */
function headerPath(raw: string): string | null {
  let path = raw.replace(HEADER_TAB_RE, "").trim();
  if (path === "/dev/null") return null;
  if (path.startsWith('"') && path.endsWith('"')) {
    const bytes: number[] = [];
    const inner = path.slice(1, -1);
    for (let i = 0; i < inner.length; i++) {
      const code = inner.charCodeAt(i);
      if (code === 92 /* '\\' */) {
        if (
          i + 3 < inner.length &&
          isOctalDigit(inner.charCodeAt(i + 1)) &&
          isOctalDigit(inner.charCodeAt(i + 2)) &&
          isOctalDigit(inner.charCodeAt(i + 3))
        ) {
          bytes.push(
            ((inner.charCodeAt(i + 1) - 48) << 6) |
              ((inner.charCodeAt(i + 2) - 48) << 3) |
              (inner.charCodeAt(i + 3) - 48),
          );
          i += 3;
        } else if (i + 1 < inner.length) {
          i += 1;
          const esc = inner.charCodeAt(i);
          if (esc === 116 /* 't' */) bytes.push(9);
          else if (esc === 110 /* 'n' */) bytes.push(10);
          else if (esc < 128) bytes.push(esc);
          else {
            for (const b of UTF8_ENCODER.encode(inner[i] as string)) bytes.push(b);
          }
        } else {
          bytes.push(92);
        }
      } else if (code < 128) {
        bytes.push(code);
      } else {
        for (const b of UTF8_ENCODER.encode(inner[i] as string)) bytes.push(b);
      }
    }
    path = UTF8_DECODER.decode(new Uint8Array(bytes));
  }
  return path.replace(AB_PREFIX_RE, "");
}

export function splitPath(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf("/");
  return at < 0 ? { dir: "", name: path } : { dir: path.slice(0, at), name: path.slice(at + 1) };
}

/** Git's patch of many files, one by one. */
export function patchFiles(patch: string): DevPatchFile[] {
  const out: DevPatchFile[] = [];
  if (!patch) return out;
  const text = patch.includes("\r") ? patch.replace(CRLF_RE, "\n") : patch;
  let blockStart: number;
  if (text.startsWith("diff --git ")) {
    blockStart = 0;
  } else {
    const idx = text.indexOf("\ndiff --git ");
    blockStart = idx < 0 ? -1 : idx + 1;
  }
  while (blockStart >= 0) {
    const nextBlock = text.indexOf("\ndiff --git ", blockStart + 11);
    const blockEnd = nextBlock < 0 ? text.length : nextBlock + 1;
    let hunksStart = -1;
    let plusRaw: string | null = null;
    let renameToRaw: string | null = null;
    let minusRaw: string | null = null;
    let renameFromRaw: string | null = null;
    let binary = false;
    let isNew = false;
    let isDeleted = false;
    let lineStart = blockStart;
    while (lineStart < blockEnd) {
      if (text.startsWith("@@ ", lineStart)) {
        hunksStart = lineStart;
        break;
      }
      const nl = text.indexOf("\n", lineStart);
      const lineEnd = nl < 0 || nl >= blockEnd ? blockEnd : nl;
      const lineLen = lineEnd - lineStart;
      if (plusRaw === null && lineLen > 4 && text.startsWith("+++ ", lineStart)) {
        plusRaw = text.slice(lineStart + 4, lineEnd);
      } else if (minusRaw === null && lineLen > 4 && text.startsWith("--- ", lineStart)) {
        minusRaw = text.slice(lineStart + 4, lineEnd);
      } else if (renameToRaw === null && lineLen > 10 && text.startsWith("rename to ", lineStart)) {
        renameToRaw = text.slice(lineStart + 10, lineEnd);
      } else if (renameFromRaw === null && lineLen > 12 && text.startsWith("rename from ", lineStart)) {
        renameFromRaw = text.slice(lineStart + 12, lineEnd);
      } else if (
        !binary &&
        (text.startsWith("Binary files ", lineStart) || text.startsWith("GIT binary patch", lineStart))
      ) {
        binary = true;
      } else if (!isNew && text.startsWith("new file mode ", lineStart)) {
        isNew = true;
      } else if (!isDeleted && text.startsWith("deleted file mode ", lineStart)) {
        isDeleted = true;
      }
      if (nl < 0 || nl >= blockEnd) break;
      lineStart = nl + 1;
    }
    const headEnd = hunksStart < 0 ? blockEnd : hunksStart;
    const path =
      (plusRaw !== null ? headerPath(plusRaw) : null) ??
      (renameToRaw !== null ? headerPath(renameToRaw) : null) ??
      (minusRaw !== null ? headerPath(minusRaw) : null) ??
      headerPath(DIFF_GIT_B_RE.exec(text.slice(blockStart, headEnd))?.[1] ?? "") ??
      "";
    if (path) {
      const lines = hunksStart < 0 ? [] : parsePatch(text.slice(hunksStart, blockEnd));
      const from = renameFromRaw !== null ? headerPath(renameFromRaw) : null;
      let added = 0;
      let removed = 0;
      for (const l of lines) {
        if (l.kind === "add") added++;
        else if (l.kind === "del") removed++;
      }
      out.push({
        path,
        ...splitPath(path),
        lines,
        added,
        removed,
        binary,
        fate: from ? "renamed" : isNew ? "added" : isDeleted ? "deleted" : null,
        from,
      });
    }
    blockStart = nextBlock < 0 ? -1 : nextBlock + 1;
  }
  return out;
}

export type DevToken = CodeToken & {
  /** Where it starts on its line, from 0. */
  column: number;
  /** A number a person may change by dragging it. */
  value?: boolean;
};

/** A plain decimal number as code writes it; hexadecimal, exponents and units stay as they are. */
const DRAGGABLE = /^\d{1,9}(\.\d{1,4})?$/;

/** The file's lines as coloured tokens. Only a line the branch has now (added) offers its numbers. */
export function fileTokens(file: DevPatchFile): DevToken[][] {
  const highlight = codeHighlighter(file.name.includes(".") ? (file.name.split(".").at(-1) ?? "") : "");
  return file.lines.map((line) => {
    if (line.kind === "hunk") return [{ kind: "comment", text: line.text, column: 0 }];
    let column = 0;
    return highlight(line.text).map((token) => {
      const at = column;
      column += token.text.length;
      const value =
        line.kind === "add" &&
        token.kind === "number" &&
        DRAGGABLE.test(token.text) &&
        !/[\w.#$-]/.test(line.text[at - 1] ?? "") &&
        !/[\w.%]/.test(line.text[column] ?? "");
      return { ...token, column: at, ...(value ? { value } : {}) };
    });
  });
}

/**
 * The value after dragging `steps` notches: a notch is worth about a hundredth of the number in a round step, with its
 * decimals kept, and a number never goes under zero.
 */
export function draggedValue(from: string, steps: number): string {
  const decimals = from.split(".")[1]?.length ?? 0;
  const start = Number(from);
  const notch = decimals > 0 ? 10 ** -decimals : Math.max(1, 10 ** (Math.floor(Math.log10(Math.max(1, start))) - 1));
  const next = Math.max(0, start + steps * notch);
  return next.toFixed(decimals);
}
