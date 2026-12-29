import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, schema, sql } from "@dougbot/db";
import {
  catalogForLocale,
  ForbiddenError,
  installMarketplaceOperation,
  listMarketplaceCatalog,
  mySidebarView,
  NotFoundError,
  projectSlug,
  ValidationError,
} from "../src";
import { mcpPreset } from "../src/connectors/presets";
import { addMember, everyoneWithout, type Fixture, setupEach } from "./fixtures";

/** Operations in the Marketplace (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-07). */

const setup = setupEach(afterEach);

const deps = (f: Fixture) => ({ db: f.db, blobs: f.artifactDeps.blobs, pubsub: f.pubsub });
const PILOT = "builtin-operation-piloto-automatico";

describe("marketplace operations", () => {
  test("every member is a curated bot, one leads, and nothing needs a placeholder left unfilled", () => {
    for (const locale of ["pt-BR", "en"]) {
      const c = catalogForLocale(locale);
      expect(c.operations.length).toBeGreaterThan(0);
      for (const op of c.operations) {
        expect(op.members.filter((m) => m.lead)).toHaveLength(1);
        expect(new Set(op.members.map((m) => m.key)).size).toBe(op.members.length);
        expect(op.playbook).toContain("{roster}");
        for (const text of [op.name, op.summary, op.description, op.playbook]) {
          expect(text).not.toContain(";");
          expect(text).not.toContain("—");
        }
        for (const m of op.members) {
          expect(c.bots.some((b) => b.id === m.botId)).toBe(true);
          expect(m.key).toMatch(/^[a-z]{2,12}$/);
          for (const r of m.routines) {
            expect(r.cron.split(" ")).toHaveLength(5);
            expect(r.prompt).toContain("{project}");
          }
        }
      }
    }
  });

  test("the catalog lists operations and keeps their bots out of the Bots tab", async () => {
    const f = await setup();
    const view = await listMarketplaceCatalog(f.db, f.owner.id, f.org.id, { locale: "pt-BR" });
    const pilot = view.operations.find((o) => o.id === PILOT);
    expect(pilot?.name).toBe("Piloto Automático");
    expect(pilot?.members.every((m) => m.role.length > 0 && m.routines.every((r) => r.rule !== null))).toBe(true);
    expect(view.bots.some((b) => b.slug.startsWith("piloto-"))).toBe(false);
  });

  test("installs the whole team for a project: names, handles, lead, playbook, routines and a sidebar category", async () => {
    const f = await setup();
    const res = await installMarketplaceOperation(deps(f), f.owner.id, f.org.id, PILOT, {
      project: "Pokémon Survivors",
      locale: "pt-BR",
    });
    const op = catalogForLocale("pt-BR").operations.find((o) => o.id === PILOT);
    if (!op) throw new Error("no operation");
    expect(res.agents).toHaveLength(op.members.length);
    expect(res.agents.map((a) => a.handle)).toEqual(op.members.map((m) => `pokemon-survivors-${m.key}`));
    expect(res.agents[0]?.name).toBe(`Pokémon Survivors ${op.members[0]?.title}`);

    const lead = res.agents.find((a) => a.lead);
    const rows = await f.db
      .select()
      .from(schema.agents)
      .where(
        inArray(
          schema.agents.id,
          res.agents.map((a) => a.id),
        ),
      );
    for (const row of rows) expect(row.reportsToAgentId).toBe(row.id === lead?.id ? null : (lead?.id ?? null));

    // Everyone reads the playbook with the real handles.
    const playbooks = await f.db
      .select()
      .from(schema.contextItems)
      .where(and(eq(schema.contextItems.orgId, f.org.id), eq(schema.contextItems.pinned, true)));
    for (const a of res.agents) {
      const mine = playbooks.find((p) => p.agentId === a.id && p.content.includes(`@${lead?.handle}`));
      expect(mine?.content).toContain("Pokémon Survivors");
      expect(mine?.content).not.toContain("{roster}");
    }

    // Routines start paused by default.
    const routines = await f.db.select().from(schema.routines).where(inArray(schema.routines.id, res.routineIds));
    expect(routines).toHaveLength(op.members.reduce((n, m) => n + m.routines.length, 0));
    expect(routines.every((r) => !r.active)).toBe(true);
    expect(routines.every((r) => !r.prompt.includes("{project}"))).toBe(true);

    const view = await mySidebarView(f.db, f.org.id, f.owner.id);
    const folder = view.folders.find((x) => x.id === res.folderId);
    expect(folder?.name).toBe("Pokémon Survivors");
    expect(folder?.items).toEqual(res.agents.map((a) => `a:${a.id}`));

    // A second project of the same name gets free handles, never someone else's.
    const again = await installMarketplaceOperation(deps(f), f.owner.id, f.org.id, PILOT, {
      project: "Pokémon Survivors",
      startNow: true,
    });
    expect(again.agents[0]?.handle).toBe(`pokemon-survivors-${op.members[0]?.key}-2`);
    const started = await f.db.select().from(schema.routines).where(inArray(schema.routines.id, again.routineIds));
    expect(started.filter((r) => r.active).length + again.pausedRoutines).toBe(started.length);
  });

  test("refuses a nameless project and an unknown operation", async () => {
    const f = await setup();
    await expect(
      installMarketplaceOperation(deps(f), f.owner.id, f.org.id, PILOT, { project: "   " }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      installMarketplaceOperation(deps(f), f.owner.id, f.org.id, "builtin-operation-nope", { project: "X" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("project slugs fit a handle and cut at a word", () => {
    expect(projectSlug("ChatDeIA")).toBe("chatdeia");
    expect(projectSlug("Uma marca com um nome bem comprido")).toBe("uma-marca-com-um");
    expect(projectSlug("!!!")).toBe("proj");
    expect(`${projectSlug("x".repeat(40))}-financeiro-2`.length).toBeLessThanOrEqual(32);
  });
});

describe("sector teams", () => {
  const keys = {
    "agencia-marketing": ["trafego", "designer", "editor", "copy"],
    ecommerce: ["pedidos", "atendimento", "estoque", "posvenda"],
    imobiliaria: ["qualificacao", "captacao", "agendamento"],
    clinica: ["agenda", "atendimento", "confirmacao"],
    infoprodutor: ["lancamentos", "conteudo", "vendas", "suporte"],
  };
  test("the five sectors use actual presets and carry the measures, examples and checklist into every team", async () => {
    const f = await setup();
    await f.db.insert(schema.connectorConnections).values({
      orgId: f.org.id,
      connector: "drive",
      toolPrefix: "drive",
      label: "Drive",
      serverUrl: "https://example.test",
      authType: "none",
      ownerUserId: f.owner.id,
    });
    const view = await listMarketplaceCatalog(f.db, f.owner.id, f.org.id, { locale: "pt-BR" });
    const sectors = view.operations.filter((op) => op.guide);
    expect(sectors.map((op) => op.slug)).toEqual(Object.keys(keys));
    for (const op of sectors) {
      const guide = op.guide;
      if (!guide) throw new Error("Missing guide");
      expect(op.members.map((m) => m.key)).toEqual(keys[op.slug as keyof typeof keys]);
      expect(op.connectors.length).toBeGreaterThan(1);
      expect(op.connectors.every((id) => mcpPreset(id) !== null)).toBe(true);
      expect(guide.indicators).toHaveLength(op.members.length);
      expect(guide.examples.length).toBeGreaterThanOrEqual(2);
      expect(guide.checklist.length).toBeGreaterThanOrEqual(op.connectors.length);
      const result = await installMarketplaceOperation(deps(f), f.owner.id, f.org.id, op.id, {
        project: op.name,
        startNow: true,
        locale: "pt-BR",
      });
      expect(result.agents.map((a) => a.key)).toEqual(op.members.map((m) => m.key));
      const ids = result.agents.map((a) => a.id);
      const agents = await f.db.select().from(schema.agents).where(inArray(schema.agents.id, ids));
      expect(agents.every((a) => a.approvalsLevel === "always" && a.approvalsLevelOwn)).toBe(true);
      const grants = await f.db.select().from(schema.agentScopes).where(inArray(schema.agentScopes.agentId, ids));
      expect(grants.some((g) => g.connectionId !== null)).toBe(false);
      const playbooks = await f.db
        .select()
        .from(schema.contextItems)
        .where(and(inArray(schema.contextItems.agentId, ids), eq(schema.contextItems.pinned, true)));
      expect(playbooks).toHaveLength(ids.length);
      for (const line of [...guide.indicators, ...guide.checklist, ...guide.examples])
        expect(playbooks.every((p) => p.content.includes(line))).toBe(true);
      const rows = await f.db.select().from(schema.routines).where(inArray(schema.routines.agentId, ids));
      expect(rows).toHaveLength(ids.length);
      for (const row of rows) {
        expect(row.active).toBe(false);
        expect(row.nextRunAt).toBeNull();
        expect(row.ownActions).toEqual([]);
        expect(row.target).toEqual({ type: "dm" });
        expect(row.prompt).toContain(op.name);
        expect(guide.indicators.some((line) => row.prompt.includes(line))).toBe(true);
      }
      expect(await f.db.select().from(schema.agentRuns).where(inArray(schema.agentRuns.agentId, ids))).toHaveLength(0);
    }
  });

  test("retries reuse the receipt, check permission again and leave other projects independent", async () => {
    const f = await setup();
    const member = await addMember(f.db, f.org.id, "member");
    const install = (project: string) =>
      installMarketplaceOperation(deps(f), member.id, f.org.id, "builtin-operation-clinica", {
        project,
        locale: "pt-BR",
      });
    const [one, two] = await Promise.all([install("Clínica"), install(" Clínica ")]);
    expect(two).toEqual(one);
    expect(
      (await mySidebarView(f.db, f.org.id, member.id)).folders.filter((folder) => folder.name === "Clínica"),
    ).toHaveLength(1);
    const listed = await listMarketplaceCatalog(f.db, member.id, f.org.id, { locale: "pt-BR" });
    expect(listed.operations.find((o) => o.slug === "clinica")?.installedLeadId).toBe(
      one.agents.find((a) => a.lead)?.id,
    );
    const other = await listMarketplaceCatalog(f.db, f.owner.id, f.org.id, { locale: "pt-BR" });
    expect(other.operations.find((o) => o.slug === "clinica")?.installedLeadId).toBeUndefined();
    const branch = await install("Clínica Norte");
    expect(branch.agents[0]?.id).not.toBe(one.agents[0]?.id);
    await everyoneWithout(f.db, f.org.id, "create_agents");
    await expect(install("Clínica")).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("a failure after importing agents rolls back the team, skills, routines and install records", async () => {
    const f = await setup();
    await f.db.execute(
      sql`alter table routines add constraint fail_confirmation check (name <> 'Confirmações de amanhã')`,
    );
    const install = () =>
      installMarketplaceOperation(deps(f), f.owner.id, f.org.id, "builtin-operation-clinica", {
        project: "Sul",
        locale: "pt-BR",
      });
    const counts = async () =>
      Promise.all(
        [schema.agents, schema.routines, schema.skills, schema.marketplaceInstalls, schema.contextItems].map(
          async (table) => (await f.db.select({ id: table.id }).from(table)).length,
        ),
      );
    const before = await counts();
    await expect(install()).rejects.toThrow();
    expect(await counts()).toEqual(before);
    await f.db.execute(sql`alter table routines drop constraint fail_confirmation`);
    expect((await install()).agents[0]?.handle).toBe("sul-agenda");
  });
});

test("operation project names never cut an emoji in the stored roster or receipt", async () => {
  const f = await setup();
  const project = "a".repeat(39);
  const result = await installMarketplaceOperation(deps(f), f.owner.id, f.org.id, PILOT, {
    project: `  ${project}🚀 end`,
  });
  expect(result.project).toBe(project);
  for (const agent of result.agents) expect(agent.name.startsWith(`${project} `)).toBe(true);
});
