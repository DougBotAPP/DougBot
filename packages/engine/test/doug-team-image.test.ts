import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { missingTexts, takeTexts } from "../scripts/doug-team-image";
import { BUNDLED_DOUG_TEAM_TEXTS, dougTeamTextsSource, loadDougTeamTexts } from "../src/doug-team/texts-load";
import { TEST_DOUG_TEAM_TEXTS } from "./doug-team-texts";

/*
 * The Doug team's texts carried by the image (docs/adr/doug-0063-protected-house-material.md, addendum 2026-12-03),
 * with the tests' stand-ins: never the real ones.
 */

const root = resolve(import.meta.dir, "../../..");
const temp = () => mkdtempSync(join(tmpdir(), "doug-image-"));

describe("where the server reads the texts", () => {
  test("its own value, nothing for `off`, else the image's file when there is one", async () => {
    const dir = temp();
    try {
      const bundled = join(dir, "doug-team-texts.json");
      expect(dougTeamTextsSource(undefined, bundled)).toBeNull();
      writeFileSync(bundled, JSON.stringify(TEST_DOUG_TEAM_TEXTS));
      expect(dougTeamTextsSource(undefined, bundled)).toBe(bundled);
      expect(dougTeamTextsSource("", bundled)).toBe(bundled);
      expect(dougTeamTextsSource("off", bundled)).toBeNull();
      expect(dougTeamTextsSource(" OFF ", bundled)).toBeNull();
      expect(dougTeamTextsSource("https://example.com/t.json", bundled)).toBe("https://example.com/t.json");
      expect(Object.keys((await loadDougTeamTexts(bundled)).agents).length).toBeGreaterThan(0);
      // A broken file is a thrown error, which the boot logs and goes on without the team.
      writeFileSync(bundled, "{ broken");
      await expect(loadDougTeamTexts(bundled)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the image's file is outside the code tree, the web app and the files", () => {
    expect(BUNDLED_DOUG_TEAM_TEXTS.startsWith("/usr/local/share/")).toBe(true);
    const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY --from=build /doug-texts/ /usr/local/share/dougbot/");
    // Taken out of /app before the image's stage copies it.
    expect(dockerfile.indexOf("doug-team-image.ts .doug-texts /doug-texts")).toBeGreaterThan(0);
    expect(dockerfile.indexOf("doug-team-image.ts")).toBeLessThan(dockerfile.indexOf("COPY --from=build /app /app"));
  });
});

describe("the build takes the context's texts out of the code tree", () => {
  const complete = () => {
    const dir = temp();
    const roster = join(dir, "roster");
    mkdirSync(join(roster, "agents"), { recursive: true });
    mkdirSync(join(roster, "skills/uma"), { recursive: true });
    writeFileSync(join(roster, "agents/ana.md"), "---\nhandle: ana\n---\n");
    mkdirSync(join(dir, "in"));
    return { dir, roster, input: join(dir, "in"), out: join(dir, "out") };
  };

  test("a complete file moves, readable by the server's user; without one the image carries none", () => {
    const at = complete();
    try {
      expect(takeTexts(at.input, at.out, at.roster)).toBe(false);
      expect(existsSync(join(at.out, "doug-team-texts.json"))).toBe(false);
      mkdirSync(at.input);
      writeFileSync(join(at.input, "texts.json"), JSON.stringify({ agents: { ana: "a" }, skills: { uma: "b" } }));
      expect(takeTexts(at.input, at.out, at.roster)).toBe(true);
      expect(existsSync(at.input)).toBe(false);
      expect(statSync(join(at.out, "doug-team-texts.json")).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(at.dir, { recursive: true, force: true });
    }
  });

  test("a broken or incomplete file fails the build, without quoting it", () => {
    const at = complete();
    try {
      writeFileSync(join(at.input, "texts.json"), "segredo {");
      expect(() => takeTexts(at.input, at.out, at.roster)).toThrow(/is not JSON$/);
      writeFileSync(join(at.input, "texts.json"), JSON.stringify({ agents: { ana: "a" }, skills: {} }));
      expect(() => takeTexts(at.input, at.out, at.roster)).toThrow("skills/uma");
    } finally {
      rmSync(at.dir, { recursive: true, force: true });
    }
  });

  test("the repository's roster is covered by the stand-ins' shape", () => {
    expect(missingTexts({ agents: {}, skills: {} }).length).toBeGreaterThanOrEqual(19 + 45);
  });
});

describe("the texts never reach git or the source offered", () => {
  test("git ignores them", () => {
    const ignored = Bun.spawnSync(["git", "check-ignore", "--quiet", ".doug-texts/texts.json"], { cwd: root });
    // A source tree with no repository (the source offered) has only the file's line to hold.
    if (ignored.exitCode !== 128) expect(ignored.exitCode).toBe(0);
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toContain("\n.doug-texts/\n");
  });

  // docs/adr/doug-0125-source-offer.md: the archive is git's export of the commit, filtered once more.
  const offer = join(root, "scripts/source-offer.ts");
  test.if(existsSync(offer))("the source archive leaves the file out even if a commit held it", async () => {
    const { leftOut } = (await import(offer)) as { leftOut: (path: string) => string | null };
    expect(leftOut(".doug-texts/texts.json")).not.toBeNull();
    expect(leftOut("packages/engine/.doug-texts/doug-team-texts.json")).not.toBeNull();
  });
});
