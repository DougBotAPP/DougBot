import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const screen = readFileSync(join(import.meta.dir, "../../src/features/settings/SkillsScreen.tsx"), "utf8");
const install = screen.slice(
  screen.indexOf("function InstallSkill("),
  screen.indexOf("\nfunction ", screen.indexOf("function InstallSkill(") + 1),
);

describe("Instalar skill › Enviar .zip on the phone, as on the web", () => {
  test("a .zip past the server's limit is refused when picked, with a way to the GitHub link", () => {
    expect(install).toContain("const tooBig = (zip?.size ?? 0) > SKILL_ZIP_BYTES;");
    expect(install).toContain('t("skills.zipTooLarge"');
    expect(install).toContain('label={t("skills.zipUseLink")}');
    expect(install).toContain('onPress={() => setTab("github")}');
    expect(install).toContain('disabled: busy || (tab === "zip" && tooBig)');
  });

  test("the screen uses the shared upload, progress, lock and cancel controls", () => {
    expect(install).toContain("useSkillInstall(action,");
    expect(install).toContain("install.zip(zip?.size, zip ? () => new File(zip.uri).base64() : undefined)");
    expect(install).toContain("locked={busy}");
    expect(install).toContain("install.sending !== null");
    expect(install).toContain('{ label: t("common.cancel"), onPress: install.cancel }');
    expect(install).toContain("<GroupedFooter>{step}</GroupedFooter>");
  });
});
