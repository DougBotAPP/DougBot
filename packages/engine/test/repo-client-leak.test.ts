import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { exemptFromNames, findHashedLeaks, nameHash, namesIn } from "../../../scripts/leak-names";

/*
 * Repository-wide guard against real client, company, person, address, domain, and phone strings in public source,
 * docs, fixtures, and sample boards. Modeled on `doug-team-leak.test.ts`: tokens are matched exclusively by SHA-256
 * hex digest so no protected word ever appears in cleartext. The hashes are in `scripts/leak-names.ts`, which the
 * source offer's packer reads too (docs/adr/doug-0125-source-offer.md).
 */

const ROOT = join(import.meta.dir, "../../..");

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".data", ".demo-seed", "coverage", "i18n-work", ".next"]);

function shouldSkipPath(relPath: string): boolean {
  if (relPath === ".env" || (relPath.startsWith(".env.") && relPath !== ".env.example")) return true;
  return exemptFromNames(relPath);
}

function collectRepoFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(ROOT, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectRepoFiles(full, out);
    } else if (entry.isFile() && !shouldSkipPath(rel)) {
      out.push(rel);
    }
  }
  return out;
}

function listRepoFiles(): string[] {
  const git = Bun.spawnSync(["git", "ls-files"], { cwd: ROOT, stdout: "pipe", stderr: "ignore" });
  if (git.exitCode === 0) {
    return git.stdout
      .toString("utf8")
      .split("\n")
      .filter((rel) => rel.length > 0 && !shouldSkipPath(rel))
      .sort();
  }
  return collectRepoFiles(ROOT).sort();
}

describe("repository client/person leak guard", () => {
  test("holds no denied client, person, address, domain, or phone hash anywhere in source, docs, or tests", () => {
    const files = listRepoFiles();
    expect(files.length).toBeGreaterThan(1000);
    const cache = new Map<string, string>();
    const hits: string[] = [];
    for (const rel of files) {
      let text: string;
      try {
        text = readFileSync(join(ROOT, rel), "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      for (const leak of namesIn(rel, text, cache)) {
        hits.push(`${rel}: ${leak}`);
      }
    }
    expect(hits).toEqual([]);
  }, 60_000);

  test("the tunnel domain does not exempt a second name or a lookalike address", () => {
    const domain = "mydoug.app";
    const label = domain.split(".")[0] as string;
    expect(namesIn("app.ts", domain)).toEqual([]);
    expect(namesIn("app.ts", `${domain}.example`)).toContain(`1-gram:${nameHash(label)}`);
    expect(namesIn("app.ts", `${domain} ${label}`)).toContain(`1-gram:${nameHash(label)}`);
  });

  test("the synthetic self-test detects 1-gram, 2-gram, and 3-gram phrases across accents and punctuation", () => {
    const d1 = new Set([nameHash("acme")]);
    const dn = new Set([nameHash("acme labs"), nameHash("acme blue labs")]);
    const first = new Set([nameHash("acme")]);
    expect(findHashedLeaks("Sem vazamento aqui.", d1, dn, first)).toEqual([]);
    expect(findHashedLeaks("Projeto ÁCME!", d1, dn, first)).toEqual([`1-gram:${nameHash("acme")}`]);
    expect(findHashedLeaks("Equipe: Acme/Labs.", d1, dn, first)).toEqual([
      `1-gram:${nameHash("acme")}`,
      `2-gram:${nameHash("acme labs")}`,
    ]);
    expect(findHashedLeaks("Clientes > Acme — Blue (Labs)", d1, dn, first)).toEqual([
      `1-gram:${nameHash("acme")}`,
      `3-gram:${nameHash("acme blue labs")}`,
    ]);
  });
});
