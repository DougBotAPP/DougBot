import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../src");
const src = (rel: string) => readFileSync(join(SRC, rel), "utf8");

describe("web first-screen and route bundle splits", () => {
  test("first-screen chat, home, and phone modules keep heavy modules out of static imports", () => {
    expect(src("components/RoutineAlertCard.tsx")).not.toMatch(/from\s+["']@\/components\/NotificationParts["']/);
    expect(src("components/QuickDecisions.tsx")).not.toMatch(
      /import\s+\{[^}]*RequestChoices[^}]*\}\s+from\s+["']\.\/RequestCard["']/,
    );
    expect(src("components/useFirstRun.ts")).not.toMatch(/from\s+["']@\/components\/Standing["']/);
    expect(src("components/RetryRun.tsx")).not.toMatch(
      /import\s+\{[^}]*ModelPickerPopover[^}]*\}\s+from\s+["']@\/components\/ai\/ModelPicker["']/,
    );
    expect(src("components/OpenOnPhone.tsx")).not.toMatch(/from\s+["']@\/components\/missions\/MissionBits["']/);
  });

  test("live editors and file conversation split heavy editors and drawer CSS out of initial imports", () => {
    const docToolbar = src("components/live/document/Toolbar.tsx");
    expect(docToolbar).toMatch(/from\s+["']\.\.\/slides\/roving["']/);
    expect(docToolbar).not.toMatch(/from\s+["']\.\.\/spreadsheet\/Toolbar["']/);
    expect(docToolbar).not.toContain("../slides/slides.css");
    expect(docToolbar).not.toContain("../spreadsheet/sheet.css");

    const fileConv = src("components/live/FileConversation.tsx");
    expect(fileConv).not.toContain("threads.css");
    expect(fileConv).not.toContain("issues.css");

    expect(src("components/live/canvas/index.ts")).not.toMatch(/from\s+["']\.\/Canvas["']/);
    expect(src("components/live/slides/index.ts")).not.toMatch(/from\s+["']\.\/Slides["']/);
    expect(src("components/live/document/index.ts")).not.toMatch(/from\s+["']\.\/DocumentEditor["']/);
    expect(src("components/live/spreadsheet/index.ts")).not.toMatch(/from\s+["']\.\/Spreadsheet["']/);
  });

  test("legal, memory, portal, dashboard, auth, shell, team, cli-mcps, and widgets splits stay intact", () => {
    for (const route of ["routes/privacy.tsx", "routes/privacidade.tsx", "routes/terms.tsx", "routes/termos.tsx"]) {
      const code = src(route);
      expect(code).not.toMatch(/from\s+["']@\/pages\/LegalPage["']/);
      expect(code).not.toMatch(/from\s+["']@\/pages\/NoLegalPage["']/);
    }

    const memoryRoute = src("routes/org.$orgId.memory.tsx");
    expect(memoryRoute).not.toMatch(/import\s+\{[^}]*MemoriesPage[^}]*\}\s+from/);
    expect(memoryRoute).not.toMatch(/import\s+\{[^}]*MemoryNotesPage[^}]*\}\s+from/);

    expect(src("components/portal/ClientChanges.tsx")).not.toContain("@/pages/portal.css");
    expect(src("components/portal/ClientChanges.tsx")).not.toMatch(/from\s+["']\.\/client-color["']/);
    expect(src("components/portal/HomeTasks.tsx")).not.toContain("@/pages/portal.css");

    expect(src("components/dashboards/ProposalBanner.tsx")).not.toMatch(/from\s+["']@\/lib\/markdown["']/);

    expect(src("components/AddPassword.tsx")).not.toMatch(/from\s+["']@\/pages\/AuthPage["']/);
    expect(src("components/DeleteWorkspace.tsx")).not.toMatch(/from\s+["']@\/components\/AddPassword["']/);
    expect(src("components/DeleteAccount.tsx")).not.toMatch(/from\s+["']@\/components\/DeleteWorkspace["']/);

    expect(src("components/AiLimitNotices.tsx")).not.toMatch(/from\s+["']@\/components\/ai\/ChangeAiDialog["']/);
    expect(src("components/entity-menus.tsx")).not.toMatch(/from\s+["']\.\/LeaveChannelDialog["']/);
    expect(src("pages/AuthorizePage.tsx")).not.toMatch(/from\s+["']@\/components\/AiApps["']/);
    expect(src("components/PhoneCallCard.tsx")).not.toMatch(/import\s+\{[^}]*openPhoneTakeoverLeg[^}]*\}\s+from/);
    expect(src("components/missions/MissionList.tsx")).not.toMatch(/from\s+["']\.\/MissionDialogs["']/);
    expect(src("components/team/TeamUsage.tsx")).not.toMatch(/from\s+["']@\/components\/PlanUsage["']/);
    expect(src("components/team/TeamUsage.tsx")).not.toMatch(/from\s+["']@\/components\/PeopleUsage["']/);
    expect(src("components/team/TeamOffice.tsx")).not.toMatch(/from\s+["']\.\/OfficePanel["']/);

    const cliMcps = src("components/cli-mcps/CliMcpsSection.tsx");
    for (const dlg of [
      "AddCliMcpDialog",
      "CliMcpAuthDialog",
      "CliMcpDiffDialog",
      "CliMcpErrorDialog",
      "RemoveCliMcpDialog",
    ]) {
      expect(cliMcps).not.toMatch(new RegExp(`from\\s+["']\\./${dlg}["']`));
    }

    const widgetsPage = src("pages/widgets/WidgetsPage.tsx");
    expect(widgetsPage).not.toMatch(/from\s+["']\.\/app\.js["']/);
    expect(widgetsPage).not.toContain("content.shadow.css");

    const widgetsWorkspace = src("pages/widgets/WidgetsWorkspace.tsx");
    expect(widgetsWorkspace).toContain("new CSSStyleSheet()");
    expect(widgetsWorkspace).toContain("adoptedStyleSheets");
  });
});
