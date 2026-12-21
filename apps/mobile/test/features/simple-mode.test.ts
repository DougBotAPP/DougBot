import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spendWords } from "../../src/features/agents/logic";
import { simpleSections, visibleSections } from "../../src/features/settings/logic";
import { screenSectionLabelKey, screenSections } from "../../src/features/shell/settings-sheet";
import { translator } from "./fixtures";

/* Simple mode on the phone (docs/adr/doug-0045-simple-mode.md): the web's rule, four entries and four blocks. */

const ALL = ["read", "invite_people", "view_audit", "view_usage", "manage_agents", "configure", "create_agents"];
const as = (role: "owner" | "member", permissions: string[]) => ({
  id: "o",
  name: "Acme",
  role,
  permissions,
  chatPrefs: {},
});
const ids = (entries: readonly { id: string }[]) => entries.map((s) => s.id);
const flat = (file: string) => readFileSync(join(import.meta.dir, "..", "..", file), "utf8").replace(/\s+/g, " ");

describe("a team's settings in simple mode", () => {
  test("Team, Connected apps, Usage and plan; Team holds what the shared rule gives it; the rest under Advanced", () => {
    const org = as("owner", [...ALL, "manage_roles"]);
    const { main, team, advanced } = simpleSections(org);
    // Governança (docs/adr/doug-0136-guardrails-and-governance.md) after the team, for who may open it.
    expect(ids(main)).toEqual(["members", "governance", "connectors", "usage"]);
    // The shared rule (`SIMPLE_SETTINGS_PARTS`, docs/adr/doug-0055-redesign-vidro.md): what agents send and bringing
    // agents in or out go with the team.
    expect(ids(team)).toEqual(["media", "invites", "roles", "import"]);
    expect(ids(advanced)).toEqual([
      "general",
      "voice",
      "skills",
      "vault",
      "access",
      "apps",
      "computers",
      "storage",
      "audit",
    ]);
    // Each section this person opens is listed once, in one place or another.
    expect(main.length + team.length + advanced.length).toBe(visibleSections(org).length);
  });

  test("permissions still decide: a member who may not invite or manage roles sees neither under Team", () => {
    const { main, team, advanced } = simpleSections(as("member", ["read"]));
    expect(ids(main)).toEqual(["members", "connectors", "usage"]);
    expect(team).toEqual([]);
    expect(ids(advanced)).not.toContain("invites");
    expect(ids(advanced)).not.toContain("audit");
    expect(ids(advanced)).not.toContain("governance");
  });

  test("Governança for who configures, manages agents, reads the audit or approves, and never under Advanced", () => {
    for (const key of ["configure", "manage_agents", "view_audit", "approve_actions"]) {
      const org = as("member", ["read", key]);
      const { main, advanced } = simpleSections(org);
      expect(ids(main)).toEqual(["members", "governance", "connectors", "usage"]);
      expect(ids(advanced)).not.toContain("governance");
      expect(visibleSections(org).find((s) => s.id === "governance")?.href).toBe("/settings/governance");
    }
  });

  test("the settings screen lists Governança after the team, in the settings entry's words", async () => {
    const { main } = simpleSections(as("owner", [...ALL, "manage_roles"]));
    expect(ids(screenSections(main))).toEqual(["members", "governance", "connectors", "usage"]);
    const t = await translator("pt-BR");
    expect(screenSectionLabelKey("members")).toBe("mobile.vidro.sheet.members");
    expect(t(screenSectionLabelKey("governance"))).not.toBe(screenSectionLabelKey("governance"));
  });

  test("the five sections in both modes (rule 4), Desenvolvedor while Modo Dev is on, a personal workspace its own", () => {
    const screen = flat("src/features/settings/WorkspaceScreen.tsx");
    expect(screen).toContain("if (personal) return <PersonalSettingsList others={others} />;");
    expect(screen).toContain("return <TeamSettingsList />;");
    expect(screen).toContain('router.push("/me/account")');
    expect(screen).toContain('router.push("/settings/general")');
    expect(screen).toContain("screenSections(main).map(");
    expect(screen).toContain("label={t(screenSectionLabelKey(s.id))}");
    expect(screen).toContain("{devSectionShown(org) ? (");
    const advanced = flat("src/features/settings/AdvancedScreen.tsx");
    expect(advanced).toContain("if (!personal) return <TeamAdvanced />;");
    expect(advanced).toContain('simpleSections(org).advanced.filter((s) => s.id !== "general")');
    expect(advanced).toContain('t("mobile.vidro.sheet.developer")');
    // Convites and Cargos stay rows of Pessoas e agentes in both modes.
    expect(flat("src/features/members/MembersPage.tsx")).toContain(
      "const team = isPersonal(org) ? [] : simpleSections(org).team;",
    );
  });
});

describe("Modo Dev (doug-0045's choice, renamed and moved to Geral)", () => {
  test("the same preference as the web's, saved as it flips, only where the server keeps it", () => {
    const sw = flat("src/features/settings/DevModeSwitch.tsx");
    expect(sw).toContain("if (org?.chatPrefs === undefined) return null;");
    expect(sw).toContain("const on = showsAdvanced(org);");
    expect(sw).toContain("{ advanced: !on }");
    expect(sw).toContain('t("mobile.vidro.sheet.devMode")');
    // In Geral for whoever opens it; in Sua conta only for who can't (one place for each person).
    expect(flat("src/features/settings/GeneralScreen.tsx")).toContain("<DevModeSwitch />");
    expect(flat("src/features/me/AccountPage.tsx")).toContain("{opensGeneral ? null : <DevModeSwitch />}");
  });

  test("its words: Modo Dev, what it shows, and that it is the person's own", async () => {
    const t = await translator("pt-BR");
    expect(t("mobile.vidro.sheet.devMode")).toBe("Modo técnico");
    expect(t("mobile.vidro.sheet.devModeOn")).toBe("Os ajustes técnicos estão visíveis para você.");
  });
});

describe("an agent's page in simple mode", () => {
  test("the mock's parts by default, the rest only with Modo Dev, each action only for who may take it", () => {
    const screen = flat("src/features/agents/AgentProfileScreen.tsx");
    expect(screen).toContain("const simpleMode = !showsAdvanced(org);");
    expect(screen).toContain("onEdit: () => openAgentInstructions(id)");
    expect(screen).toContain("onConnect: () => openAgentAccess(id)");
    expect(screen).toContain("onChange: () => (rightHand ? openRightHandSettings() : openChangeAi(id))");
    expect(screen).toContain("exactAiLine(");
    // The mock's profile (face, name, what it does, Conversar and Ligar, Pode usar, Como trabalha) is all there is in
    // simple mode: no "Avançado" under it and no "···" over it; Modo Dev shows the rest of the page.
    const view = flat("src/features/agents/ProfileView.tsx");
    expect(view).toContain("{p.simple ? null : (");
    expect(view).not.toContain("SimpleBlocks");
    expect(screen).toContain("{...(details && !rightHand && !simpleMode ? {");
    // Each app's second line says what it reaches there: its account, and "só lê" when it only reads.
    const permissions = flat("src/features/agents/AgentPermissionsScreen.tsx");
    expect(permissions).toContain(
      "const account = connections?.find((x) => x.id === r.connectionId)?.accountLabel?.trim() || null;",
    );
  });

  test("addresses still open what they name: the instructions' screen and one agent's access", () => {
    const layout = flat("app/(app)/_layout.tsx");
    expect(layout).toContain('name="agent-instructions/[id]" options={{ ...pushed, ...scrollUnder }}');
    expect(flat("app/(app)/settings/access.tsx")).toContain("<AccessScreen {...(agent ? { agentId: agent } : {})} />");
    expect(flat("src/features/settings/AccessScreen.tsx")).toContain(
      "const list = agentId ? all.filter((a) => a.id === agentId) : all;",
    );
  });

  test("Gasto in words: the plan's windows, the budget in money for who manages agents, else its share", async () => {
    const t = await translator("pt-BR");
    const now = new Date(2026, 10, 20);
    // Money and percent formats space with a no-break space.
    const words = (input: Parameters<typeof spendWords>[2]) =>
      spendWords(t, "pt-BR", input)?.replace(/\s/g, " ") ?? null;
    const money = { kind: "money" as const, spentUsd: 12, budgetUsd: 50, fraction: 0.24 };
    expect(words({ plan: null, budget: true, spend: money, usesDefault: false, admin: true, now })).toBe(
      "US$ 12,00 de US$ 50,00 em novembro",
    );
    expect(words({ plan: null, budget: true, spend: money, usesDefault: false, admin: false, now })).toBe(
      "24% do orçamento do agente",
    );
    expect(
      words({
        plan: { account: "Claude Max", line: "semana 40%" },
        budget: false,
        spend: null,
        usesDefault: true,
        admin: true,
        now,
      }),
    ).toBe("Claude Max · semana 40%");
    expect(words({ plan: null, budget: false, spend: null, usesDefault: false, admin: true })).toBe(null);
  });
});
