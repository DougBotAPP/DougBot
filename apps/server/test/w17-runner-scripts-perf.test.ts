import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Glob } from "bun";
import { isStopCommand } from "../../../deploy/meeting-bot/gate";
import { unsafeStatements } from "../../../scripts/check-migrations";
import { ciTestRuns, covers, notRun, readCi, type TestRun, testFiles } from "../../../scripts/ci-tests";
import { isGitInternalPath, touchesGitInternals } from "../runner/git-guard";
import { registryExportValue } from "../runner/login-path";
import { formatMacLook, type MacLookRaw } from "../runner/mac-desktop";
import { normalizeRequestPath } from "../runner/paths";
import { homeBusy, orgsMove, repointAlternates } from "../runner/service-move";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("git-guard fast path parity", () => {
  const refIsGitInternalPath = (p: string): boolean =>
    p
      .split(/[\\/]+/)
      .map((part) => part.toLowerCase().replace(/[. ]+$/, ""))
      .some((part) => part === ".git" || part === "git~1");

  test("isGitInternalPath and touchesGitInternals match segment-split reference across edge spellings", () => {
    const cases = [
      "",
      ".git",
      ".GIT",
      ".git/",
      "/.git",
      ".git/config",
      "repos/a/b/.git/hooks/post-merge",
      "repos/a/.GIT/config",
      "repos/a/.git./config",
      "repos/a/.git /config",
      "repos/a/.git. . /config",
      "repos/a/.git..",
      "repos\\a\\.git\\config",
      "repos\\a\\GIT~1\\HEAD",
      "repos/a/git~1../config",
      "repos//a//.git//index",
      ".gitignore",
      ".gitattributes",
      "repos/a/.github/ci.yml",
      "repos/a.git/README.md",
      "repos/a/.git .txt/x",
      " .git",
      "git",
      "git~10/x",
      "src/components/Chat.tsx",
    ];
    for (const p of cases) {
      expect(isGitInternalPath(p)).toBe(refIsGitInternalPath(p));
    }
    expect(touchesGitInternals("src/a.ts", "/Users/dev/repo/.git/config")).toBe(true);
    expect(touchesGitInternals("src/a.ts", "C:\\Users\\dev\\repo\\.git\\config")).toBe(true);
    expect(touchesGitInternals("src/a.ts", "/Users/dev/repo/src/a.ts")).toBe(false);
  });
});

describe("mac-desktop formatMacLook optimization parity", () => {
  test("skips empty labels, caches bounded unknown roles, handles depth bounds and lazy attrs", () => {
    const unknownNodes: MacLookRaw["nodes"] = [];
    for (let i = 0; i < 300; i++) {
      unknownNodes.push({ role: `AXCustomWidget_${i}`, name: i === 299 ? "Tail" : "", depth: i % 9 });
    }
    const raw: MacLookRaw = {
      app: "Notes",
      title: "",
      screen: { width: 1440, height: 900 },
      nodes: [
        { role: "AXGroup", name: "", depth: -2 },
        { role: "AXGroup", name: "   ", value: "   ", depth: 0 },
        {
          role: "AXButton",
          name: "Submit",
          depth: 3.7,
          focused: true,
          checked: true,
          enabled: false,
          bounds: { x: 1, y: 2, width: 20, height: 10 },
        },
        {
          role: "AXCheckBox",
          name: "Opt",
          depth: 10,
          checked: false,
          token: "t-opt",
          bounds: { x: 5, y: 6, width: 12, height: 12 },
        },
        {
          role: "AXButton",
          name: "Plain",
          depth: Number.NaN,
          bounds: { x: 20, y: 30, width: 40, height: 15 },
        },
        ...unknownNodes,
      ],
    };

    let n = 0;
    const { reply, boxes } = formatMacLook(raw, () => `e${++n}`);
    expect(reply.title).toBe("");
    const lines = reply.snapshot.split("\n");
    expect(lines[0]).toBe('      - button "Submit" (focused, checked, disabled)');
    expect(lines[1]).toBe('            - checkbox "Opt" [ref=e1] (unchecked)');
    expect(lines[2]).toBe('- button "Plain" [ref=e2]');
    expect(lines[3]).toBe('    - customwidget "Tail"');
    expect(boxes.get("e1")).toEqual({
      role: "checkbox",
      name: "Opt",
      x: 5,
      y: 6,
      width: 12,
      height: 12,
      token: "t-opt",
    });
    expect(boxes.get("e2")).toEqual({ role: "button", name: "Plain", x: 20, y: 30, width: 40, height: 15 });
    expect("token" in (boxes.get("e2") ?? {})).toBe(false);
  });
});

describe("service-move Dirent traversal parity", () => {
  test("homeBusy, orgsMove and repointAlternates handle symlinks, depth=0 and leaf alternates", () => {
    const root = mkdtempSync(path.join(tmpdir(), "w17-svc-"));
    tempDirs.push(root);

    // orgsMove ignores symlinked folders under orgs/
    const home = path.join(root, "home");
    const externalOrg = path.join(root, "external-org");
    mkdirSync(path.join(home, "orgs", "host-org"), { recursive: true });
    mkdirSync(externalOrg, { recursive: true });
    writeFileSync(path.join(home, "orgs", "host-org", "config.json"), '{"managedBy":"host"}');
    writeFileSync(path.join(externalOrg, "config.json"), '{"managedBy":"desktop"}');
    symlinkSync(externalOrg, path.join(home, "orgs", "linked-org"));
    expect(orgsMove(home)).toBe(true);

    // homeBusy ignores regular file named SingletonLock and symlinked dirs, catches live symlink lock
    const profileDir = path.join(home, "browser", "profiles", "p1");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(path.join(profileDir, "SingletonLock"), "not-a-symlink");
    const extProfile = path.join(root, "ext-profile");
    mkdirSync(extProfile, { recursive: true });
    symlinkSync("host-99", path.join(extProfile, "SingletonLock"));
    symlinkSync(extProfile, path.join(home, "browser", "profiles", "linked"));
    expect(homeBusy(home, (pid) => pid === 99)).toBeNull();
    rmSync(path.join(profileDir, "SingletonLock"));
    symlinkSync("host-99", path.join(profileDir, "SingletonLock"));
    expect(homeBusy(home, (pid) => pid === 99)).toBe(`a browser still has ${profileDir} open`);

    // repointAlternates updates at depth=0 (leaf) and skips unchanged/symlinked/node_modules dirs
    const from = path.join(root, ".agentes-runner");
    const to = path.join(root, ".dougbot-runner");
    const leafRepo = path.join(root, "ws", "a", "b");
    const leafAlt = path.join(leafRepo, "objects", "info", "alternates");
    mkdirSync(path.dirname(leafAlt), { recursive: true });
    writeFileSync(leafAlt, `${from}/git-cache/x.git/objects\n`);

    const nmAlt = path.join(root, "ws", "node_modules", "pkg", "objects", "info", "alternates");
    mkdirSync(path.dirname(nmAlt), { recursive: true });
    writeFileSync(nmAlt, `${from}/git-cache/nm.git/objects\n`);

    expect(repointAlternates([leafRepo], from, to, 0)).toEqual([leafAlt]);
    expect(readFileSync(leafAlt, "utf8")).toBe(`${to}/git-cache/x.git/objects\n`);
    // Second run with no matching prefix rewrites nothing
    expect(repointAlternates([path.join(root, "ws")], from, to, 5)).toEqual([]);
    expect(readFileSync(nmAlt, "utf8")).toBe(`${from}/git-cache/nm.git/objects\n`);
  });
});

describe("paths normalizeRequestPath fast path parity", () => {
  const refNormalize = (input: string): string => {
    if (typeof input !== "string") throw new Error("bad_request");
    if (input.includes("\0")) throw new Error("bad_request");
    let p = input.replace(/\\/g, "/").trim();
    if (p === "/workspace" || p === "/workspace/") p = "";
    else if (p.startsWith("/workspace/")) p = p.slice(11);
    if (p.startsWith("/") || /^[a-zA-Z]:/.test(p)) throw new Error("outside_workspace");
    const parts = p.split("/").filter((s) => s !== "" && s !== ".");
    if (parts.includes("..")) throw new Error("outside_workspace");
    return parts.join("/");
  };

  test("matches reference output and error classification on clean, dirty, unicode and adversarial inputs", () => {
    const inputs = [
      "",
      "a",
      "a/b/c.txt",
      "...",
      ".git",
      "a/.hidden/file.ts",
      "src/café/relatório.ts",
      "café",
      "a/b/café",
      "/workspace",
      "/workspace/",
      "/workspace/src/app.ts",
      "/workspace/ a/b",
      "/workspace/a/b ",
      "/workspace//a",
      "/workspace/C:/x",
      "/workspace/../x",
      "/workspace/a\0b",
      ".",
      "..",
      "./a",
      "a/.",
      "a/./b",
      "a/../b",
      "a//b",
      "a/b/",
      "a\\b\\c",
      " a/b",
      "a/b ",
      "\ta/b",
      "\u00a0a/b",
      "a/b\u2000",
      "C:/Windows",
      "c:foo",
      "1:foo",
      "/etc/passwd",
      "a\0b",
      "a/b\0",
      "\0",
    ];
    for (const input of inputs) {
      let refVal: string | undefined;
      let refErr: string | undefined;
      try {
        refVal = refNormalize(input);
      } catch (e) {
        refErr = (e as Error).message;
      }
      if (refErr !== undefined) {
        let gotCode: string | undefined;
        try {
          normalizeRequestPath(input);
        } catch (e) {
          gotCode = (e as { code?: string }).code;
        }
        expect(gotCode).toBe(refErr);
      } else {
        expect(normalizeRequestPath(input)).toBe(refVal as string);
      }
    }
  });
});

describe("login-path registryExportValue single-pass hex decoder parity", () => {
  const regFile = (withBom: boolean, ...lines: string[]) => {
    const body = Buffer.from(`${lines.join("\r\n")}\r\n`, "utf16le");
    return withBom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
  };

  test("decodes BOM/no-BOM, wrapped hex(1|2|7), uppercase keys, short hex tokens and repeated calls cleanly", () => {
    const value = "%USERPROFILE%\\.local\\bin;C:\\Users\\José\\bin;D:\\日本語;E:\\Привет";
    const hex = [...Buffer.from(`${value}\0`, "utf16le")]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(",")
      .replace(/(.{60,70}?,)/g, "$1\\\r\n  ");
    const env = { USERPROFILE: "C:\\Users\\José" };
    const expected = "C:\\Users\\José\\.local\\bin;C:\\Users\\José\\bin;D:\\日本語;E:\\Привет";

    // Repeated calls verify reused TextDecoder resets BOM state cleanly.
    const withBom = regFile(
      true,
      "Windows Registry Editor Version 5.00",
      "",
      "[HKEY_CURRENT_USER\\Environment]",
      `"PATH"=hex(2):${hex}`,
    );
    const withoutBom = regFile(false, `"Path"=hex(7):${hex},`);
    expect(registryExportValue(withBom, env)).toBe(expected);
    expect(registryExportValue(withoutBom, env)).toBe(expected);
    expect(registryExportValue(withBom, env)).toBe(expected);

    // Single-digit hex and extra whitespace/commas match parseInt(..., 16)
    expect(registryExportValue(regFile(true, '"Path"=hex(1): 41, 0, , 42, 0 , 0, 0'))).toBe("AB");
    expect(registryExportValue(regFile(true, '"Path"="C:\\\\Tools\\\\\\"Bin\\""'))).toBe('C:\\Tools\\"Bin"');
    expect(registryExportValue(regFile(true, '"Path"=hex(2):'))).toBeNull();
  });
});

describe("extension lang.ts and voice.ts optimization parity", () => {
  test("chosenMessage fast path matches placeholder expansion for plain and parameterized keys", async () => {
    const langMod = (await import(path.resolve(REPO_ROOT, "apps/extension/src/lang.ts"))) as {
      loadLanguage: () => Promise<void>;
      chosenMessage: (name: string, sub?: string | string[]) => string | null;
    };
    const enMessages = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "apps/extension/static/_locales/en/messages.json"), "utf8"),
    ) as Record<string, { message: string; placeholders?: Record<string, { content: string }> }>;
    const fixture = {
      ...enMessages,
      dollarWithoutPlaceholders: { message: "Price is $USD$ only" },
      placeholdersWithoutDollar: { message: "Plain label", placeholders: { x: { content: "$1" } } },
      multiContent: {
        message: "Hello $PAIR$ and $UNKNOWN$",
        placeholders: { pair: { content: "$1 ($2)" }, fixed: { content: "static" } },
      },
      fixedPlaceholder: { message: "Static $FIXED$", placeholders: { fixed: { content: "literal" } } },
    };

    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevFetch = g.fetch;
    const prevDoc = g.document;
    try {
      g.chrome = {
        storage: { local: { get: async () => ({ uiLanguage: "en" }) } },
        runtime: { getURL: (u: string) => u },
      };
      g.fetch = async () => ({ ok: true, json: async () => fixture });
      g.document = { documentElement: { lang: "" } };
      await langMod.loadLanguage();

      expect(langMod.chosenMessage("setupConnect")).toBe("Connect");
      expect(langMod.chosenMessage("missingKey")).toBeNull();
      expect(langMod.chosenMessage("dollarWithoutPlaceholders", "10")).toBe("Price is $USD$ only");
      expect(langMod.chosenMessage("placeholdersWithoutDollar", "10")).toBe("Plain label");
      expect(langMod.chosenMessage("offline", "dougbot.app")).toBe(
        "Couldn't reach dougbot.app. Check your connection and try again.",
      );
      expect(langMod.chosenMessage("agentConfirm", ["Doug", "Send"])).toBe(
        "Doug wants to click “Send”. This can't be undone.",
      );
      expect(langMod.chosenMessage("agentConfirm", "Doug")).toBe("Doug wants to click “”. This can't be undone.");
      expect(langMod.chosenMessage("multiContent", ["Ana", "admin"])).toBe("Hello Ana (admin) and $UNKNOWN$");
      expect(langMod.chosenMessage("fixedPlaceholder")).toBe("Static literal");
    } finally {
      g.chrome = {
        storage: { local: { get: async () => ({ uiLanguage: "auto" }) } },
        runtime: { getURL: (u: string) => u },
      };
      await langMod.loadLanguage();
      if (prevChrome === undefined) delete g.chrome;
      else g.chrome = prevChrome;
      if (prevFetch === undefined) delete g.fetch;
      else g.fetch = prevFetch;
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
    }
  });

  test("peaksOf matches Math.max(...slice) reference across sizes and NaN edge cases", async () => {
    const voiceMod = (await import(path.resolve(REPO_ROOT, "apps/extension/src/voice.ts"))) as {
      peaksOf: (levels: number[]) => number[];
    };
    const refPeaksOf = (levels: number[]): number[] => {
      if (levels.length === 0) return [];
      const size = Math.max(1, Math.ceil(levels.length / 64));
      const out: number[] = [];
      for (let i = 0; i < levels.length; i += size) {
        out.push(Math.round(Math.max(...levels.slice(i, i + size)) * 100) / 100);
      }
      return out;
    };

    for (const n of [0, 1, 17, 63, 64, 65, 128, 129, 3000]) {
      const levels = Array.from({ length: n }, (_, i) => (Math.sin(i * 0.17) + 1) * 0.5);
      expect(voiceMod.peaksOf(levels)).toEqual(refPeaksOf(levels));
    }
    const withNaN = [0.2, Number.NaN, 0.8, 0.1, 0.5, 0.4];
    expect(voiceMod.peaksOf(withNaN)).toEqual(refPeaksOf(withNaN));
  });
});

describe("meeting-bot gate isStopCommand fast-reject parity", () => {
  const refIsStopCommand = (rawText: string, sessionCode: string): boolean => {
    const normalized = rawText.trim().toLowerCase().replace(/^@+/, "").replace(/\s+/g, " ");
    if (normalized === "notes stop") return true;
    const code = sessionCode.trim().toLowerCase();
    if (!code) return false;
    return normalized === `notes stop ${code}` || normalized === `notes stop [${code}]`;
  };

  test("matches reference on all whitespace, @-prefix, casing, Unicode and near-miss inputs", () => {
    const samples = [
      "",
      "   ",
      "@",
      "@@@",
      "notes",
      "notes sto",
      "notes stop",
      "NOTES STOP",
      "  @Notes   STOP  ",
      "@@notes\t\nstop",
      "\u00a0\u3000@NOTES stop\u00a0",
      "\ufeffnotes stop",
      "@ notes stop",
      "@ @notes stop",
      "notes stop a1b2c3",
      "notes stop [a1b2c3]",
      "  @@NOTES   STOP   [A1B2C3]  ",
      "notes stop [other9]",
      "notes stop extra",
      "No thanks",
      "Nice work!",
      "Not now",
      "please notes stop",
      "DougBot Notes: envie notes stop [a1b2c3]",
    ];
    for (const code of ["a1b2c3", " A1B2C3 ", ""]) {
      for (const s of samples) {
        expect(isStopCommand(s, code)).toBe(refIsStopCommand(s, code));
      }
    }
  });
});

describe("scripts/ci-tests cached globRegex and partitioned notRun parity", () => {
  const refCovers = (p: string, f: string): boolean => {
    if (p.includes("*")) {
      return new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`).test(f);
    }
    return f === p || f.startsWith(`${p}/`);
  };
  const refNotRun = (files: readonly string[], runs: readonly TestRun[]): string[] =>
    files.filter((f) => !runs.some((r) => r.paths.some((p) => refCovers(p, f))));

  test("matches reference on synthetic partitions and live CI workflow", () => {
    const syntheticRuns: TestRun[] = [
      {
        job: "a",
        paths: ["packages/db", "packages/engine/test/*.test.ts", "apps/web/test/foo.test.ts"],
        onServer: false,
      },
      { job: "b", paths: ["packages/engine/test/*.test.ts", "scripts"], onServer: true },
    ];
    const syntheticFiles = [
      "packages/db/test/x.test.ts",
      "packages/dbx/test/x.test.ts",
      "packages/engine/test/a.test.ts",
      "packages/engine/test/sub/a.test.ts",
      "apps/web/test/foo.test.ts",
      "apps/web/test/bar.test.ts",
      "scripts/check.test.ts",
    ];
    for (const r of syntheticRuns) {
      for (const p of r.paths) {
        for (const f of syntheticFiles) expect(covers(p, f)).toBe(refCovers(p, f));
      }
    }
    expect(notRun(syntheticFiles, syntheticRuns)).toEqual(refNotRun(syntheticFiles, syntheticRuns));

    const liveRuns = ciTestRuns(readCi());
    const liveFiles = testFiles(REPO_ROOT);
    expect(notRun(liveFiles, liveRuns)).toEqual([]);
  });
});

describe("scripts/check-migrations single-pass SQL scanner parity", () => {
  const REF_MARKER = /^--\s*deploy-safe:\s*\S/;
  const REF_NOT_SQL = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*/g;
  const REF_UNSAFE: [RegExp, string][] = [
    [/\bDROP\b(?!\s+NOT\s+NULL\b)/i, "drops"],
    [/\bRENAME\b/i, "renames"],
    [/\bALTER\s+(?:COLUMN\s+)?(?:""|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i, "changes a column's type"],
    [/\bSET\s+NOT\s+NULL\b/i, "sets NOT NULL"],
    [
      /\bADD\s+COLUMN\b(?![^;]*\b(?:DEFAULT|GENERATED|serial|bigserial|smallserial)\b)[^;]*\bNOT\s+NULL\b/i,
      "adds a NOT NULL column without a default",
    ],
  ];

  const refUnsafeStatements = (sql: string): string[] => {
    const hits: string[] = [];
    const blank = sql.replace(REF_NOT_SQL, (m) => m.replace(/[^\n]/g, " "));
    const ends = [...blank.matchAll(/;[ \t]*$|;/gm)].map((m) => m.index + m[0].length);
    let start = 0;
    let line = 1;
    for (const end of [...ends, sql.length]) {
      const statement = sql.slice(start, end);
      start = end;
      if (!(statement.match(REF_NOT_SQL) ?? []).some((m) => REF_MARKER.test(m))) {
        const code = statement.replace(REF_NOT_SQL, (m) =>
          m.startsWith("--") ? "" : `${m[0]}${m.replace(/[^\n]/g, "")}${m[0]}`,
        );
        for (const [pattern, what] of REF_UNSAFE) {
          const hit = pattern.exec(code);
          if (hit) hits.push(`${line + (code.slice(0, hit.index).match(/\n/g)?.length ?? 0)}: ${what}`);
        }
      }
      line += statement.match(/\n/g)?.length ?? 0;
    }
    return hits;
  };

  test("matches reference 100% across every SQL migration in packages/db/migrations/", () => {
    const files = [...new Glob("packages/db/migrations/*.sql").scanSync({ cwd: REPO_ROOT })].sort();
    expect(files.length).toBeGreaterThan(200);
    for (const file of files) {
      const sql = readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(unsafeStatements(sql)).toEqual(refUnsafeStatements(sql));
    }
  });

  test("matches reference on synthetic SQL edge cases (CRLF, multi-stmt lines, multiline strings, comments)", () => {
    const edgeCases = [
      // Two statements on one line: trailing marker only covers the second statement
      'ALTER TABLE "a" DROP COLUMN "x"; ALTER TABLE "b" DROP COLUMN "y"; -- deploy-safe: second only\n',
      // CRLF line endings with and without markers
      'ALTER TABLE "a" DROP COLUMN "x"; -- deploy-safe: crlf ok\r\nALTER TABLE "a" DROP COLUMN "y";\r\n',
      // Multiline string literal with escaped quotes before an unsafe statement
      'UPDATE "t" SET "body" = \'line1\n\'\'DROP TABLE x;\'\'\nline3\';\nALTER TABLE "t" RENAME TO "t2";\n',
      // Comment split between SET and NOT NULL
      'ALTER TABLE "t" ALTER COLUMN "c" SET -- comment\n NOT NULL;\n',
      // Blank deploy-safe marker must NOT suppress warning
      '-- deploy-safe:   \nALTER TABLE "t" DROP COLUMN "x";\n',
      // Tight marker with no space after -- or :
      '--deploy-safe:ok\nALTER TABLE "t" DROP COLUMN "x";\n',
      // Safe CREATE TABLE / CREATE INDEX (hits file pre-check fast exit)
      'CREATE TABLE "ok" ("id" uuid PRIMARY KEY, "name" text NOT NULL);\nCREATE INDEX "ok_idx" ON "ok" ("name");\n',
      // Unclosed quote before EOF
      'ALTER TABLE "t" DROP COLUMN \'unclosed',
      // ADD COLUMN with GENERATED / DEFAULT / serial vs bare NOT NULL
      'ALTER TABLE "t" ADD COLUMN "a" text GENERATED ALWAYS AS (\'x\') STORED NOT NULL;\n' +
        'ALTER TABLE "t" ADD COLUMN "b" text NOT NULL;\n',
    ];
    for (const sql of edgeCases) {
      expect(unsafeStatements(sql)).toEqual(refUnsafeStatements(sql));
    }
  });
});
