import type { Mission } from "../api/types";
import { type PatchLine, parsePatch } from "../lib/artifacts";
import { type CodeToken, codeHighlighter } from "../lib/code";
import { isOpenMission, waitingParts } from "../lib/missions";
import type { DevChanges, DevCheck, DevPull } from "./types";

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

const lastPart = (path: string) => path.replace(/\/+$/, "").split("/").at(-1) ?? "";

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

export type DevWord =
  | "plan"
  | "needsYou"
  | "working"
  | "preparing"
  | "paused"
  | "failed"
  | "checking"
  | "ready"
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
  if (m.status === "proposed") return "plan";
  if (waitingParts(m).length > 0) return "needsYou";
  if (m.worktreeState === "preparing") return "preparing";
  if (m.runningTasks > 0) return "working";
  if (m.status === "paused") return "paused";
  if (m.pull?.state === "open") {
    if (m.pull.checks === "failed") return "failed";
    if (m.pull.draft) return "draft";
    if (m.pull.checks === "running") return "checking";
    return m.pull.checks === "passed" ? "ready" : "open";
  }
  return "noPull";
}

/** What waits for this person: a decision, a plan to start, a pull request to merge or one whose checks failed. */
export const DEV_FOR_ME: readonly DevWord[] = ["needsYou", "plan", "ready", "failed"];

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
  if (changes && onGitHub && changes.commits.length > 0 && changes.head !== gh.remoteSha && pull?.state === "open") {
    return { kind: "push", commits: changes.commits.length };
  }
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
}

/** A path as git writes it in a header: quoted when it has odd characters, after its `a/` or `b/`. */
function headerPath(raw: string): string | null {
  let path = raw.replace(/\t.*$/, "").trim();
  if (path === "/dev/null") return null;
  if (path.startsWith('"') && path.endsWith('"')) {
    const bytes: number[] = [];
    const inner = path.slice(1, -1);
    for (let i = 0; i < inner.length; i++) {
      const octal = /^\\([0-7]{3})/.exec(inner.slice(i, i + 4));
      if (octal) {
        bytes.push(Number.parseInt(octal[1] as string, 8));
        i += 3;
      } else if (inner[i] === "\\" && i + 1 < inner.length) {
        i += 1;
        const c = inner[i] as string;
        bytes.push(...new TextEncoder().encode(c === "t" ? "\t" : c === "n" ? "\n" : c));
      } else bytes.push(...new TextEncoder().encode(inner[i] as string));
    }
    path = new TextDecoder().decode(new Uint8Array(bytes));
  }
  return path.replace(/^[ab]\//, "");
}

export function splitPath(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf("/");
  return at < 0 ? { dir: "", name: path } : { dir: path.slice(0, at), name: path.slice(at + 1) };
}

/** Git's patch of many files, one by one. */
export function patchFiles(patch: string): DevPatchFile[] {
  const out: DevPatchFile[] = [];
  for (const block of patch.replace(/\r\n?/g, "\n").split(/^(?=diff --git )/m)) {
    if (!block.startsWith("diff --git ")) continue;
    const hunks = block.search(/^@@ /m);
    const head = hunks < 0 ? block : block.slice(0, hunks);
    const named = (line: string) => {
      const found = new RegExp(`^${line.replaceAll("+", "\\+")} (.+)$`, "m").exec(head)?.[1];
      return found ? headerPath(found) : null;
    };
    const path =
      named("+++") ??
      named("rename to") ??
      named("---") ??
      headerPath(/^diff --git .+ ("?b\/.+)$/m.exec(head)?.[1] ?? "") ??
      "";
    if (!path) continue;
    const lines = hunks < 0 ? [] : parsePatch(block.slice(hunks));
    out.push({
      path,
      ...splitPath(path),
      lines,
      added: lines.filter((l) => l.kind === "add").length,
      removed: lines.filter((l) => l.kind === "del").length,
      binary: /^(Binary files |GIT binary patch)/m.test(head),
    });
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
