import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeBrainArgs } from "../../runner/brain";
import { cliSkillsOf, SKILL_BODY_MAX, skillMarkdown, writeSkillsPlugin } from "../../runner/cli-skills";

/** An agent's skills as Claude Code loads its own (docs/adr/doug-0068-agent-as-cli-session.md §6). */

test("skills: only well-formed ones, each a SKILL.md in a plugin the runner owns, loaded with --plugin-dir", () => {
  const skills = cliSkillsOf([
    { slug: "relatorio-semanal", description: "Monta o relatório\nde segunda.", body: "1. Leia o Drive." },
    { slug: "../fora", description: "x", body: "y" },
    { slug: "relatorio-semanal", description: "dup", body: "dup" },
    { slug: "grande", description: "x", body: "a".repeat(SKILL_BODY_MAX + 1) },
    "nope",
  ]);
  expect(skills).toEqual([
    { slug: "relatorio-semanal", description: "Monta o relatório de segunda.", body: "1. Leia o Drive." },
  ]);
  expect(skillMarkdown(skills[0] as never)).toBe(
    '---\nname: relatorio-semanal\ndescription: "Monta o relatório de segunda."\n---\n\n1. Leia o Drive.\n',
  );

  const root = mkdtempSync(path.join(os.tmpdir(), "cli-skills-"));
  const dir = writeSkillsPlugin(root, "agent-1", skills);
  expect(dir).toBe(path.join(root, "skills", "agent-1"));
  const file = path.join(dir ?? "", "skills", "relatorio-semanal", "SKILL.md");
  expect(readFileSync(file, "utf8")).toContain("1. Leia o Drive.");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(path.join(dir ?? "", ".claude-plugin", "plugin.json"), "utf8")).name).toBe(
    "agent-skills",
  );
  // None any more: the folder goes.
  expect(writeSkillsPlugin(root, "agent-1", [])).toBeNull();
  expect(existsSync(dir ?? "")).toBe(false);
  expect(writeSkillsPlugin(root, "../x", skills)).toBeNull();

  const args = claudeBrainArgs({
    session: "s",
    resume: false,
    permissionMode: "acceptEdits",
    pluginDirs: ["/r/skills/a"],
  } as never);
  expect(args.slice(args.indexOf("--plugin-dir"), args.indexOf("--plugin-dir") + 2)).toEqual([
    "--plugin-dir",
    "/r/skills/a",
  ]);
});

test("writeSkillsPlugin skips rewrite on warm identical skills and invalidates on change, deletion, or mutation", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cli-skills-cache-"));
  try {
    const initial = [
      { slug: "alpha", description: "First", body: "Body A" },
      { slug: "beta", description: "Second", body: "Body B" },
    ];
    const dir = writeSkillsPlugin(root, "agent-cache", initial);
    expect(dir).not.toBeNull();
    const pluginJson = path.join(dir ?? "", ".claude-plugin", "plugin.json");
    const st1 = statSync(pluginJson);

    // Fresh cloned array/objects with byte-identical content hit the warm cache without rewriting plugin.json.
    const freshCopy = initial.map((s) => ({ slug: `${s.slug}`, description: `${s.description}`, body: `${s.body}` }));
    expect(writeSkillsPlugin(root, "agent-cache", freshCopy)).toBe(dir);
    const st2 = statSync(pluginJson);
    expect(st2.ino).toBe(st1.ino);
    expect(st2.mtimeMs).toBe(st1.mtimeMs);

    // Mutating caller's input after the write must not poison the cached snapshot.
    (initial[0] as { body: string }).body = "Mutated in place";
    expect(writeSkillsPlugin(root, "agent-cache", initial)).toBe(dir);
    expect(readFileSync(path.join(dir ?? "", "skills", "alpha", "SKILL.md"), "utf8")).toContain("Mutated in place");

    // External deletion of the plugin folder triggers a clean rebuild.
    rmSync(dir ?? "", { recursive: true, force: true });
    expect(writeSkillsPlugin(root, "agent-cache", initial)).toBe(dir);
    expect(existsSync(path.join(dir ?? "", "skills", "beta", "SKILL.md"))).toBe(true);

    // External replacement of plugin.json triggers a rewrite.
    writeFileSync(pluginJson, "{}\n");
    rmSync(pluginJson);
    writeFileSync(pluginJson, '{"name":"tampered"}\n');
    expect(writeSkillsPlugin(root, "agent-cache", initial)).toBe(dir);
    expect(JSON.parse(readFileSync(pluginJson, "utf8")).name).toBe("agent-skills");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
