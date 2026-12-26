import { describe, expect, test } from "bun:test";
import type { Mission } from "../src/api/types";
import {
  askedChanges,
  changesStamp,
  checksInOrder,
  devForMe,
  devPicks,
  devPlaceOf,
  devProjects,
  devRepoPicks,
  devStep,
  devWord,
  draggedValue,
  fileTokens,
  patchFiles,
  pullSettling,
  withPull,
} from "../src/dev/logic";
import type { DevChanges, DevCheck, DevPull, DevPullRequest, DevReview } from "../src/dev/types";

const mission = (o: Partial<Mission> = {}) =>
  ({
    id: "m1",
    title: "Frete",
    status: "active",
    repoDir: "repos/loja",
    runningTasks: 0,
    canAct: true,
    pending: { decisions: 0, provisional: 0, reviews: 0, suggestions: 0, joinRequests: 0, commands: 0 },
    ...o,
  }) as Mission;
const pullOf = (o: Partial<NonNullable<Mission["pull"]>> = {}) => ({
  number: 12,
  title: "Frete",
  url: "https://github.com/acme/loja/pull/12",
  state: "open" as const,
  draft: false,
  checks: "passed" as const,
  ...o,
});

describe("the list", () => {
  test("missions sit under their project: the repository, else its folder, else none", () => {
    const list = devProjects([
      mission({ id: "a", repo: "acme/Loja" }),
      mission({ id: "b", repoDir: "site/" }),
      mission({ id: "c" }),
      mission({ id: "d", repoDir: "" }),
    ]);
    expect(list.map((p) => [p.name, p.missions.map((m) => m.id)])).toEqual([
      ["Loja", ["a", "c"]],
      ["site", ["b"]],
      [null, ["d"]],
    ]);
  });

  test("one word says what it needs, and only what waits for me is for me", () => {
    const waits = { ...mission().pending, decisions: 1 };
    const cases: [Partial<Mission>, string][] = [
      [{ status: "proposed", plan: { ...mission().plan, total: 2 } }, "plan"],
      [{ status: "proposed", plan: { ...mission().plan, total: 0 } }, "working"],
      [{ pending: waits, pull: pullOf() }, "needsYou"],
      [{ runningTasks: 1, pull: pullOf() }, "working"],
      [{ pull: pullOf() }, "ready"],
      [{ pull: pullOf({ checks: "failed" }) }, "failed"],
      [{ pull: pullOf({ checks: "running" }) }, "checking"],
      [{ pull: pullOf({ checks: "none" }) }, "open"],
      [{ pull: pullOf({ draft: true }) }, "draft"],
      [{ pull: pullOf({ merge: "conflict" }) }, "conflict"],
      [{ pull: pullOf({ merge: "behind" }) }, "behind"],
      [{ pull: pullOf({ merge: "blocked" }) }, "blocked"],
      [{ status: "done", pull: pullOf({ state: "merged" }) }, "merged"],
      [{}, "noPull"],
    ];
    for (const [given, word] of cases) expect(devWord(mission(given))).toBe(word as never);
    expect(devForMe(cases.map(([c]) => mission(c))).map((x) => x.word)).toEqual([
      "plan",
      "needsYou",
      "ready",
      "failed",
      "conflict",
      "behind",
    ]);
    expect(devForMe([mission({ canAct: false, pull: pullOf() })])).toEqual([]);
  });

  test("a new request offers each project once, with the folder of each agent that has it", () => {
    const at = (id: string) => ({ id }) as Mission["machine"];
    expect(
      devPicks([
        mission({ id: "a", agentId: "junin", repo: "acme/loja", machine: at("mac") }),
        mission({ id: "b", agentId: "nilo", repo: "acme/loja", repoDir: "outra/loja", machine: at("pc") }),
        mission({ id: "c", agentId: "junin", repo: "acme/loja", machine: at("mac") }),
        mission({ id: "d", agentId: "nilo", repoDir: "" }),
      ]),
    ).toEqual([
      {
        id: expect.any(String) as unknown as string,
        name: "acme/loja",
        agentId: "junin",
        folders: [
          { agentId: "junin", machineId: "mac", folder: "repos/loja" },
          { agentId: "nilo", machineId: "pc", folder: "outra/loja" },
        ],
      },
    ]);
  });

  test("the first request has a project to choose: what GitHub reaches, last worked on first, none twice", () => {
    const repo = (fullName: string, day: number) => ({
      fullName,
      updatedAt: `2026-12-${String(day).padStart(2, "0")}`,
    });
    const reached = [
      repo("acme/antigo", 1),
      repo("acme/loja", 9),
      { fullName: "acme/nunca", updatedAt: null },
      repo("acme/site", 8),
    ];
    expect(devRepoPicks([], reached).map((p) => p.name)).toEqual([
      "acme/loja",
      "acme/site",
      "acme/antigo",
      "acme/nunca",
    ]);
    const picks = devPicks([mission({ id: "a", repo: "acme/Loja" })]);
    expect(devRepoPicks(picks, reached).map((p) => p.name)).toEqual(["acme/site", "acme/antigo", "acme/nunca"]);
    expect(
      devRepoPicks(
        [],
        Array.from({ length: 130 }, (_, i) => repo(`acme/r${i}`, 2)),
      ),
    ).toHaveLength(100);
  });
});

const folder = (o: Partial<NonNullable<DevChanges["changes"]>> = {}, busy = false): DevChanges => ({
  state: "ready",
  why: null,
  dir: ".worktrees/m1",
  busy,
  changes: {
    branch: "agentes/1/frete",
    head: "a1",
    repo: "acme/loja",
    files: [{ path: "frete.ts", status: "M", additions: 1, deletions: 1, loose: false }],
    more: false,
    commits: [{ sha: "a1", subject: "Frete", author: "Dev", at: "2026-12-20T00:00:00Z" }],
    ...o,
  },
});
const check = (status: DevCheck["status"]): DevCheck => ({
  id: status,
  name: status,
  status,
  summary: null,
  url: null,
  startedAt: null,
  completedAt: null,
  actions: true,
});
const github = (pull: Partial<DevPullRequest> | null, o: Partial<DevPull> = {}): DevPull => ({
  state: "ready",
  miss: null,
  repo: "acme/loja",
  branch: "agentes/1/frete",
  baseBranch: "main",
  remoteSha: "a1",
  remoteCommits: null,
  compareUrl: null,
  pull: pull && ({ number: 12, state: "open", draft: false, headSha: "a1", merge: "ready", ...pull } as DevPullRequest),
  checks: [],
  previews: [],
  can: { read: true, push: true, open: true, update: true, merge: true, rerun: true, issues: true },
  ...o,
});

describe("the next step", () => {
  const loose = folder({ files: [{ path: "a", status: "M", additions: 1, deletions: 0, loose: true }] });
  const cases: [string, DevChanges | null, DevPull | null, string][] = [
    ["the agent is writing", folder({}, true), github({}), "busy"],
    ["something isn't saved, whatever GitHub says", loose, github({}), "commit"],
    [
      "a commit GitHub lacks comes before its checks",
      folder({ head: "b2" }),
      github({}, { checks: [check("failed")] }),
      "push",
    ],
    [
      "someone moved the branch further on GitHub: nothing to send, its checks say what is next",
      folder(),
      github({}, { remoteSha: "c3", remoteCommits: ["a1", "c3"], checks: [check("failed")] }),
      "failed",
    ],
    ["no pull request yet", folder(), github(null, { remoteSha: null }), "open"],
    ["it was closed", folder(), github({ state: "closed" }), "open"],
    ["a conflict comes first", folder(), github({ merge: "conflict" }, { checks: [check("running")] }), "conflict"],
    ["a failed check", folder(), github({}, { checks: [check("passed"), check("failed")] }), "failed"],
    ["checks run", folder(), github({}, { checks: [check("passed"), check("running")] }), "checking"],
    ["a draft", folder(), github({ draft: true }), "draft"],
    ["main moved", folder(), github({ merge: "behind" }), "behind"],
    ["GitHub's rules hold it", folder(), github({ merge: "blocked" }), "blocked"],
    ["ready", folder(), github({}, { checks: [check("passed"), check("skipped")] }), "merge"],
    [
      "the computer is off and the pull request is ready",
      { ...folder(), state: "offline", changes: null },
      github({}),
      "merge",
    ],
    ["merged", folder(), github({ state: "merged" }), "merged"],
    ["work went on after the merge", loose, github({ state: "merged" }), "commit"],
    ["no GitHub, all saved", folder(), github(null, { state: "no_github" }), "nothing"],
    ["nothing done yet", folder({ commits: [], files: [] }), github(null, { remoteSha: null }), "nothing"],
  ];
  for (const [name, f, g, kind] of cases) test(name, () => expect(devStep(f, g).kind).toBe(kind as never));

  test("only the commits GitHub lacks are sent", () => {
    const two = folder({
      head: "b2",
      commits: [
        { sha: "a1", subject: "Frete", author: "Dev", at: "2026-12-20T00:00:00Z" },
        { sha: "b2", subject: "Teste", author: "Dev", at: "2026-12-20T00:00:00Z" },
      ],
    });
    expect(devStep(two, github({}, { remoteCommits: ["a1"] }))).toEqual({ kind: "push", commits: 1 });
  });

  test("a commit goes to GitHub with it only where the agent may push", () => {
    expect(devStep(loose, github({}))).toEqual({ kind: "commit", files: 1, push: true });
    expect(devStep(loose, github(null, { state: "no_github" }))).toEqual({ kind: "commit", files: 1, push: false });
  });

  test("GitHub is asked often only while something moves there", () => {
    expect(pullSettling(github({}, { checks: [check("queued")] }))).toBe(true);
    expect(pullSettling(github({ merge: "checking" }))).toBe(true);
    expect(pullSettling(github({}, { previews: [{ name: "Preview", url: null, state: "building" }] }))).toBe(true);
    expect(pullSettling(github({ state: "merged" }, { checks: [check("running")] }))).toBe(false);
    expect(pullSettling(github({}))).toBe(false);
  });

  test("the list's word is the button's: what GitHub says now goes over what was kept", () => {
    const kept = mission({ pull: pullOf() });
    expect(devWord(withPull(kept, github({ merge: "conflict" }, { checks: [check("running")] })))).toBe("conflict");
    expect(devWord(withPull(kept, github({}, { checks: [check("passed"), check("failed")] })))).toBe("failed");
    expect(withPull(kept, github(null)).pull).toBeNull();
    expect(withPull(kept, github(null, { state: "no_github" }))).toBe(kept);
    expect(withPull(kept, undefined)).toBe(kept);
  });

  test("checks that ask for someone come first, then what still runs", () => {
    const given = (["passed", "running", "failed", "skipped", "queued"] as const).map(check);
    expect(checksInOrder(given).map((c) => c.status)).toEqual(["failed", "running", "queued", "passed", "skipped"]);
  });

  test("who asked for changes stands until they approve or it is dismissed; a comment takes nothing back", () => {
    const said = (login: string, state: DevReview["state"], minute: number) =>
      ({ id: minute, login, state, body: "", url: "", at: `2026-12-20T10:0${minute}:00Z` }) as DevReview;
    const reviews = [
      said("ana", "approved", 3),
      said("lia", "changes_requested", 1),
      said("ana", "changes_requested", 0),
      said("lia", "commented", 4),
    ];
    expect(askedChanges(reviews)).toEqual(["lia"]);
  });

  test("the patch is read again only when the files moved", () => {
    expect(changesStamp(folder())).toBe(changesStamp(folder()));
    expect(changesStamp(folder())).not.toBe(changesStamp(loose));
    expect(changesStamp(null)).toBe("");
  });
});

describe("the patch", () => {
  const PATCH = `diff --git a/src/frete.ts b/src/frete.ts
index 1..2 100644
--- a/src/frete.ts
+++ b/src/frete.ts
@@ -8,4 +8,5 @@ export
 export function frete(total: number) {
-  return total >= 20000 ? 0 : 1800
+  return total >= 16000 ? 0 : 0x1f + a2 // 99
+++ i;
 }
diff --git a/logo.png b/logo.png
index 3..4 100644
Binary files a/logo.png and b/logo.png differ
diff --git "a/pre\\303\\247o novo.css" "b/pre\\303\\247o novo.css"
new file mode 100644
--- /dev/null
+++ "b/pre\\303\\247o novo.css"
@@ -0,0 +1 @@
+a { width: 10px; margin: 1.50; z-index: -3 }
diff --git a/velho.ts b/novo.ts
similarity index 100%
rename from velho.ts
rename to novo.ts
diff --git a/fim.ts b/fim.ts
deleted file mode 100644
--- a/fim.ts
+++ /dev/null
@@ -1 +0,0 @@
-x
`;
  test("each file with its path, its counts and its lines", () => {
    const files = patchFiles(PATCH);
    expect(files.map((f) => [f.dir, f.name, f.added, f.removed, f.binary])).toEqual([
      ["src", "frete.ts", 2, 1, false],
      ["", "logo.png", 0, 0, true],
      ["", "preço novo.css", 1, 0, false],
      ["", "novo.ts", 0, 0, false],
      ["", "fim.ts", 0, 1, false],
    ]);
    expect(files.map((f) => f.fate)).toEqual([null, null, "added", "renamed", "deleted"]);
    expect(files[3]?.from).toBe("velho.ts");
    expect(files[0]?.lines.at(3)).toMatchObject({
      kind: "add",
      new: 9,
      text: "  return total >= 16000 ? 0 : 0x1f + a2 // 99",
    });
    expect(patchFiles("")).toEqual([]);
  });

  test("only plain numbers of added lines are dragged, at their place on the line", () => {
    const values = patchFiles(PATCH).map((f) =>
      fileTokens(f).flatMap((line) => line.filter((t) => t.value).map((t) => [t.text, t.column])),
    );
    expect(values[0]).toEqual([
      ["16000", 18],
      ["0", 26],
    ]);
    expect(values[2]).toEqual([["1.50", 25]]);
    expect(values[4]).toEqual([]);
  });

  test("a drag moves by a round step, keeps the decimals and stops at zero", () => {
    expect([draggedValue("16000", 1), draggedValue("16000", -20)]).toEqual(["17000", "0"]);
    expect([draggedValue("150", 1), draggedValue("7", 3), draggedValue("0", 2)]).toEqual(["160", "10", "2"]);
    expect([draggedValue("1.50", 1), draggedValue("0.5", -9)]).toEqual(["1.51", "0.0"]);
  });

  test("patchFiles handles CRLF, leading preamble, octal UTF-8 + escape sequences, GIT binary patch, and tab timestamps", () => {
    const crlfPatch = [
      "Commit message preamble",
      'diff --git "a/dir/a\\t\\"b\\"\\\\\\342\\202\\254.ts" "b/dir/a\\t\\"b\\"\\\\\\342\\202\\254.ts"',
      '--- "a/dir/a\\t\\"b\\"\\\\\\342\\202\\254.ts"\t2026-01-01',
      '+++ "b/dir/a\\t\\"b\\"\\\\\\342\\202\\254.ts"\t2026-01-02',
      "@@ -1,1 +1,2 @@",
      " const a = 1;",
      "+const b = 2;",
      "diff --git a/bin.dat b/bin.dat",
      "GIT binary patch",
      "literal 0",
      "",
    ].join("\r\n");
    const files = patchFiles(crlfPatch);
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({
      path: 'dir/a\t"b"\\€.ts',
      dir: "dir",
      name: 'a\t"b"\\€.ts',
      added: 1,
      removed: 0,
      binary: false,
      fate: null,
    });
    expect(files[1]).toMatchObject({
      path: "bin.dat",
      added: 0,
      removed: 0,
      binary: true,
    });
  });
});

describe("where a request works", () => {
  const lead = { id: "iris", machineId: "vps" };
  const pick = (name: string, folder?: string) =>
    ({
      name,
      folders: folder ? [{ agentId: "iris", machineId: "vps", folder }] : [],
    }) as unknown as Parameters<typeof devPlaceOf>[0];

  test("a repository goes by its name, unless the lead already keeps it in a folder of its own", () => {
    expect(devPlaceOf(pick("acme/loja"), lead)).toEqual({ repo: "acme/loja" });
    expect(devPlaceOf(pick("acme/loja", "repos/Acme/loja"), lead)).toEqual({ repo: "acme/loja" });
    expect(devPlaceOf(pick("acme/loja", "work/loja"), lead)).toEqual({ folder: "work/loja" });
  });

  test("another agent's or another computer's folder is not the lead's: a folder's name is only said", () => {
    expect(devPlaceOf(pick("site", "site"), lead)).toEqual({ folder: "site" });
    expect(devPlaceOf(pick("site", "site"), { id: "teo", machineId: "vps" })).toEqual({ named: "site" });
    expect(devPlaceOf(pick("site", "site"), { id: "iris", machineId: "mac" })).toEqual({ named: "site" });
    expect(devPlaceOf(undefined, lead)).toBeNull();
  });
});
