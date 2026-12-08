import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const screen = readFileSync(join(import.meta.dir, "../../src/features/settings/SkillsScreen.tsx"), "utf8");
const slice = (from: string) =>
  screen.slice(screen.indexOf(from), screen.indexOf("\nfunction ", screen.indexOf(from) + 1));
const install = slice("function InstallSkill(");
const sheet = slice("function ComputerSkillsSheet(");

// docs/adr/doug-0153-skills-from-the-computer.md
describe("Instalar habilidade › Do computador on the phone, as the web's tab", () => {
  test("a row over the tabs opens the computer's skills in a sheet, unless an agent's link opened the screen", () => {
    expect(install).toContain("useComputerSkills(orgId, personal, !initialUrl)");
    expect(install).toContain('label={t("skills.tab.computer")}');
    expect(install).toContain("sheet.open(<ComputerSkillsSheet personal={personal} />)");
  });

  test("the new skills come checked, the broken ones say why, one press installs them", () => {
    expect(sheet).toContain("newComputerSkills(computer.skills)");
    expect(sheet).toContain("computerSkillProblemText(t, k)");
    expect(sheet).toContain('type: "importComputer", machineId: computer.id, folders');
    expect(sheet).toContain('label={t("skills.computerAgain")}');
    expect(sheet).toContain('disabled={computer?.state !== "ready" || picked.size === 0}');
  });
});
