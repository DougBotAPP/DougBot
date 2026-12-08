import { describe, expect, test } from "bun:test";
import type { ComputerSkill, SkillComputer } from "../src/api/types";
import { computerSkillProblemText, computerStateText, newComputerSkills } from "../src/lib/skills";

const t = ((key: string, params?: Record<string, unknown>) =>
  `${key}${params ? ` ${JSON.stringify(params)}` : ""}`) as never;

const skill = (over: Partial<ComputerSkill>): ComputerSkill => ({
  folder: ".claude/skills/notes",
  cli: "claude",
  name: "notes",
  description: "Notes.",
  ...over,
});

// docs/adr/doug-0153-skills-from-the-computer.md
describe("skills from the person's computer", () => {
  test("only the new ones that can be installed come checked", () => {
    expect(
      newComputerSkills([
        skill({}),
        skill({ folder: ".codex/skills/review", name: "review", replaces: "installed" }),
        skill({ folder: ".codex/skills/old", name: "old", replaces: "removed" }),
        skill({ folder: ".codex/skills/x", name: "x", problem: { code: "skill.no_skill_md", message: "none" } }),
      ]),
    ).toEqual([".claude/skills/notes"]);
  });

  test("a computer that can't be read says why; a ready one says nothing", () => {
    const at = (state: SkillComputer["state"]): SkillComputer => ({
      id: "m",
      name: "Mac",
      os: "darwin",
      state,
      skills: [],
    });
    expect(computerStateText(t, at("ready"))).toBeNull();
    expect(computerStateText(t, at("offline"))).toBe('skills.computerOffline {"computer":"Mac"}');
    expect(computerStateText(t, at("outdated"))).toBe('skills.computerOutdated {"computer":"Mac"}');
    expect(computerStateText(t, at("system"))).toBe('skills.computerSystem {"computer":"Mac"}');
  });

  test("a skill with nothing wrong has no reason", () => {
    expect(computerSkillProblemText(t, skill({}))).toBe("");
    expect(computerSkillProblemText(t, skill({ problem: { code: "skill.no_skill_md", message: "none" } }))).toStartWith(
      "skills.pickSkipped",
    );
  });
});
