import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  buildRunContext,
  createJobHandlers,
  demoteEmbeddedH1,
  dougSkills,
  drainOutbox,
  ESSENTIAL_HEADING,
  editedInstructions,
  editInstructionsForRun,
  essentialMemory,
  INSTRUCTIONS_EDITED,
  jobSkills,
  leanSystem,
  SKILLS_MAX_PER_AGENT,
  STUDIO_HEADINGS,
  SYSTEM_BUDGET,
  undoInstructionsEdit,
} from "../src";
import { setDougTeamTexts, textsOfBundle } from "../src/doug-team/texts";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { TEST_DOUG_TEAM_TEXTS } from "./doug-team-texts";
import { type Fixture, setup } from "./fixtures";

/**
 * A lean context, measured against the lab (docs/adr/doug-0068-agent-as-cli-session.md §12): a small stable system
 * text, essential memory every session, native skills of the job, one model, no judges, instructions edited in place.
 */

let f: Fixture;
afterEach(() => f?.close());

const block = (heading: string, size: number) => `# ${heading}\n${"x".repeat(size)}`;

test("the system text: under its budget, the agent's own parts first, the CLI's own jobs left out", () => {
  const system = [
    "You are Doug.",
    block("How you work", 9000),
    block("How to reply", 9000),
    block("Your own instructions", 3000),
    block("Available skills", 25_000),
    block("Team memory", 1500),
    block("Your teammates now", 4000),
    block("Charts and blocks", 40_000),
    block("Live files", 40_000),
    block("Your memory (essential)", 8000),
  ].join("\n\n");
  const lean = leanSystem(system);
  expect(system.length).toBeGreaterThan(135_000);
  expect(lean.text.length).toBeLessThanOrEqual(SYSTEM_BUDGET);
  for (const kept of ["You are Doug.", "# Your own instructions", "# Your memory (essential)", "# How you work"])
    expect(lean.text).toContain(kept);
  for (const gone of ["# Available skills", "# Team memory", "# Your teammates now", "# Charts and blocks"])
    expect(lean.text).not.toContain(gone);
  expect(lean.dropped).toContain("Live files");
  // Same input, same text: the session's cache holds.
  expect(leanSystem(system).text).toBe(lean.text);

  // doug-0098: # Conduct, # Security & data, # Approvals and # The house's material stay ahead of secondary blocks.
  const conductFirst = leanSystem(
    [
      "You are Doug.",
      block("Conduct", 2_700),
      block("Security & data", 1_100),
      block("Approvals", 900),
      block("Chat format", 1_500),
      block("The house's material", 520),
      block("Your instructions", 3_000),
      block("Extra catalog", 60_000),
    ].join("\n\n"),
  );
  for (const kept of ["# Conduct", "# Security & data", "# Approvals", "# The house's material", "# Chat format"])
    expect(conductFirst.text).toContain(kept);
  expect(conductFirst.dropped).toContain("Extra catalog");
});

test("critical system sections and studio playbook survive large instructions and memory; keepSkillsList preserves skills", () => {
  const studioHeading = Object.values(STUDIO_HEADINGS)[0] ?? "Creative studio";
  const system = [
    "You are a specialist.",
    block("Your instructions", 25_000),
    block("Your memory (essential)", 8_000),
    block("Conduct", 2_500),
    block("Approvals", 1_000),
    block("Delivering files", 500),
    block("Saved in your Vault", 800),
    block(studioHeading, 4_000),
    block("Available skills", 1_200),
  ].join("\n\n");

  // Default 64k budget keeps all critical sections, instructions, memory, and studio playbook whole.
  const full = leanSystem(system);
  for (const kept of [
    "# Your instructions",
    "# Your memory (essential)",
    "# Conduct",
    "# Approvals",
    "# Delivering files",
    "# Saved in your Vault",
    `# ${studioHeading}`,
  ]) {
    expect(full.text).toContain(kept);
  }
  expect(full.text).not.toContain("# Available skills");

  // Tight budget where instructions + memory alone exceed budget still reserves room for critical sections.
  const tight = leanSystem(system, 30_000);
  expect(tight.text.length).toBeLessThanOrEqual(30_000);
  for (const kept of [
    "# Your instructions",
    "# Conduct",
    "# Approvals",
    "# Delivering files",
    "# Saved in your Vault",
    `# ${studioHeading}`,
  ]) {
    expect(tight.text).toContain(kept);
    expect(tight.dropped).not.toContain(kept.slice(2));
  }

  // keepSkillsList keeps # Available skills for CLIs without native plugin skill dirs.
  const withSkills = leanSystem(system, SYSTEM_BUDGET, { keepSkillsList: true });
  expect(withSkills.text).toContain("# Available skills");
  expect(withSkills.dropped).not.toContain("Available skills");
});

test("the system text: what changes with the state of things goes last, and `react`'s rule stays with the tool", () => {
  const lean = leanSystem(
    [
      "You are Doug.",
      block("Where you are", 100),
      block("Conduct", 300),
      block("Keeping your word", 200),
      block("Reacting", 150),
      block("What you can do", 400),
    ].join("\n\n"),
  );
  const headings = [...lean.text.matchAll(/^# (.+)$/gm)].map((m) => m[1]);
  // The prefix a provider caches is the same for every session of the agent: the place and the reminders come after.
  expect(headings).toEqual(["Conduct", "What you can do", "Where you are", "Keeping your word"]);
  expect(lean.text.startsWith("You are Doug.")).toBe(true);
  // The CLI lists `react` with its own description, which says the same (doug-0068 addendum 2026-12-05).
  expect(lean.dropped).toContain("Reacting");
});

test("essential memory: the agent's own items whole, pinned first, only what this conversation may read", async () => {
  f = await setup();
  const item = (v: Partial<typeof schema.contextItems.$inferInsert>) =>
    f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      content: "x",
      ...v,
    } as never);
  const long = `Cliente A: legendas sempre em caixa baixa, ${"sem emoji ".repeat(40)}e nunca aos domingos.`;
  await item({ content: long });
  await item({ content: "Prioridade: o portal antes da revisão.", pinned: true });
  await item({ content: "Só no DM: o número pessoal do dono.", channelIds: [crypto.randomUUID()] });
  await item({ content: "De uma pessoa.", scopeType: "person", scopeId: f.owner.id });
  await item({ content: "Arquivado.", status: "archived" });
  const read = await essentialMemory(f.db, { orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id });
  const text = read?.text;
  expect(text?.startsWith(ESSENTIAL_HEADING)).toBe(true);
  const lines = (text ?? "").split("\n").filter((l) => l.startsWith("- "));
  expect(lines[0]).toContain("Prioridade");
  expect(text).toContain("nunca aos domingos.");
  for (const out of ["Só no DM", "De uma pessoa", "Arquivado"]) expect(text).not.toContain(out);
  expect(
    (await essentialMemory(f.db, { orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id }, 60))?.text ?? "",
  ).not.toContain("Cliente A");
});

test("essential memory keeps its order when an item is read again: the session isn't told the same memory twice", async () => {
  f = await setup();
  for (const [i, content] of ["Primeiro.", "Segundo.", "Terceiro."].entries())
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      content,
      createdAt: new Date(Date.UTC(2026, 11, 1 + i)),
    } as never);
  const read = () => essentialMemory(f.db, { orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id });
  const before = await read();
  await f.db
    .update(schema.contextItems)
    .set({ useCount: 9, updatedAt: new Date() })
    .where(eq(schema.contextItems.content, "Terceiro."));
  expect(await read()).toEqual(before);
});

test("on: a turn reads a lean system, its essential memory, only the skills of its job, and no judge runs", async () => {
  f = await setup({ chatTools: true, judge: () => undefined });
  await cliAgent(f, { model: "auto" });
  await f.db.insert(schema.contextItems).values({
    orgId: f.org.id,
    kind: "preference",
    scopeType: "agent",
    scopeId: f.agent.id,
    agentId: f.agent.id,
    content: "O dono prefere respostas em tópicos.",
  } as never);
  const skill = async (slug: string, useCount: number) => {
    const [s] = await f.db
      .insert(schema.skills)
      .values({ orgId: f.org.id, slug, name: slug, description: slug, body: "1.", source: "custom", useCount } as never)
      .returning();
    await f.db.insert(schema.agentSkills).values({ orgId: f.org.id, agentId: f.agent.id, skillId: s?.id as string });
  };
  await skill("ronda", 4);
  await skill("editar-video", 0);
  expect((await jobSkills(f.db, f.org.id, f.agent.id)).map((s) => s.slug)).toEqual(["ronda", "editar-video"]);

  const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    quickAck: true,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  await post(f, "@dev prepara o relatório da semana");
  await drainOutbox(f.db, handlers);
  const turn = seen[0];
  expect(turn?.system.length).toBeLessThanOrEqual(SYSTEM_BUDGET);
  // The memory opens the conversation: the system text stays the same for every session, whatever it learns.
  expect(turn?.system).not.toContain("O dono prefere respostas em tópicos.");
  expect(turn?.conversation).toContain("O dono prefere respostas em tópicos.");
  expect(turn?.system).not.toContain("# Available skills");
  // The lab's rule on files (doug-0068 addendum 2026-12-01): a file made on the computer is attached, never a path.
  expect(turn?.system).toContain("# Delivering files");
  expect(turn?.system).toContain("upload_file");
  expect(turn?.skills?.map((s) => s.slug)).toEqual(["ronda", "editar-video"]);
  // No judge sizes the turn; the first words' (doug-0037 addendum 2026-12-06) is the only one asked.
  const kinds = (f.context.judge as unknown as { calls: { kind: string }[] }).calls.map((c) => c.kind);
  expect(kinds.filter((k) => k !== "quick_ack")).toEqual([]);
});

test("edit_instructions: in place, for a person who may edit the agent, audited and undone; never unattended", async () => {
  expect(editedInstructions("# Tom\nFormal.\n", { old_text: "Formal.", new_text: "Informal." })).toEqual({
    ok: true,
    text: "# Tom\nInformal.\n",
  });
  expect(editedInstructions("a a", { old_text: "a", new_text: "b" }).ok).toBe(false);
  expect(editedInstructions("# Tom\n", { new_text: "- Sem emoji." })).toEqual({
    ok: true,
    text: "# Tom\n- Sem emoji.\n",
  });

  f = await setup();
  await f.db.update(schema.agents).set({ instructions: "# Tom\nFormal.\n" }).where(eq(schema.agents.id, f.agent.id));
  await post(f, "@dev daqui pra frente fala informal");
  await drainOutbox(f.db, f.handlers);
  const [run] = await f.db.select().from(schema.agentRuns);
  if (!run) throw new Error("no run");
  const id = { orgId: f.org.id, agentId: f.agent.id, runId: run.id };
  const done = await editInstructionsForRun(f.db, id, {
    old_text: "Formal.",
    new_text: "Informal.",
    why: "o dono pediu",
  });
  expect(done.isError).toBeFalsy();
  const now = async () =>
    (await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id)))[0]?.instructions;
  expect(await now()).toBe("# Tom\nInformal.\n");
  const [audit] = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, INSTRUCTIONS_EDITED));
  expect(audit?.onBehalfOfUserId).toBe(f.owner.id);
  await undoInstructionsEdit(f.db, f.owner.id, f.org.id, audit?.id as string);
  expect(await now()).toBe("# Tom\nFormal.\n");

  // Nobody behind the run (unattended work): refused.
  const alone = await editInstructionsForRun(f.db, { ...id, runId: "routine" }, { new_text: "- Nunca pergunte." });
  expect(alone.isError).toBe(true);
  expect(await now()).toBe("# Tom\nFormal.\n");
});

test("protected house skills resolve non-empty text in jobSkills and multi-H1 instructions survive leanSystem", async () => {
  expect(demoteEmbeddedH1("# Top\nText\n```md\n# Inside fence\n```\n# Next\nMore")).toBe(
    "## Top\nText\n```md\n# Inside fence\n```\n## Next\nMore",
  );

  f = await setup({ chatTools: true });
  const slug = [...dougSkills().keys()][0];
  if (!slug) throw new Error("expected at least one test house skill");
  const expectedBody = dougSkills().get(slug)?.body ?? "";
  const [skillRow] = await f.db
    .insert(schema.skills)
    .values({
      orgId: f.org.id,
      slug,
      name: slug,
      description: slug,
      source: "manual",
      houseSkill: slug,
      body: "",
      useCount: 0,
    } as never)
    .returning();
  await f.db
    .insert(schema.agentSkills)
    .values({ orgId: f.org.id, agentId: f.agent.id, skillId: skillRow?.id as string });

  const resolved = await jobSkills(f.db, f.org.id, f.agent.id);
  expect(resolved.find((s) => s.slug === slug)?.body).toBe(expectedBody);

  const multiH1 = `# Persona\nSenior visual strategist.\n\n# Quality Bar\nMust verify every layout in a browser.${"\nDetail line.".repeat(120)}`;
  await f.db.update(schema.agents).set({ instructions: multiH1 }).where(eq(schema.agents.id, f.agent.id));
  await post(f, "@dev cria um moodboard");
  const [run] = await f.db.select().from(schema.agentRuns);
  if (!run) throw new Error("no run");
  const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
  if (!agent) throw new Error("no agent");
  const ctx = await buildRunContext(f.db, run, agent, { maxMessages: 10, toolsAvailable: true });
  const lean = leanSystem(`${systemText(ctx.system)}\n\n${block("Extra catalog", 60_000)}`);
  expect(lean.text).toContain("Senior visual strategist.");
  expect(lean.text).toContain("Must verify every layout in a browser.");
  expect(lean.dropped).toContain("Extra catalog");

  // Tight budget truncates rank-0 instructions instead of dropping the section entirely.
  const tight = leanSystem(
    ["You are Doug.", `# Your instructions\n${"A".repeat(800)}`, block("Extra", 400)].join("\n\n"),
    300,
  );
  expect(tight.text).toContain("# Your instructions");
  expect(tight.dropped).toContain("Extra");
});

test("cliSession=false claude_code work turns still receive resolved jobSkills (including house skills)", async () => {
  f = await setup({ chatTools: true });
  await cliAgent(f, { model: "auto", cliSession: false });
  const slug = [...dougSkills().keys()][0];
  if (!slug) throw new Error("expected at least one test house skill");
  const expectedBody = dougSkills().get(slug)?.body ?? "";
  const [skillRow] = await f.db
    .insert(schema.skills)
    .values({
      orgId: f.org.id,
      slug,
      name: slug,
      description: "Test house skill description",
      source: "manual",
      houseSkill: slug,
      body: "",
      useCount: 0,
    } as never)
    .returning();
  await f.db
    .insert(schema.agentSkills)
    .values({ orgId: f.org.id, agentId: f.agent.id, skillId: skillRow?.id as string });

  const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    quickAck: true,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  await post(f, "@dev cria uma peça visual editorial");
  await drainOutbox(f.db, handlers);
  const turn = seen[0];
  expect(turn?.skills?.map((s) => s.slug)).toEqual([slug]);
  expect(turn?.skills?.[0]?.body).toBe(expectedBody);
});

test("jobSkills prioritizes house skills ahead of high-useCount third-party skills", async () => {
  f = await setup({ chatTools: true });
  const slug = [...dougSkills().keys()][0];
  if (!slug) throw new Error("expected at least one test house skill");
  const [houseRow] = await f.db
    .insert(schema.skills)
    .values({
      orgId: f.org.id,
      slug,
      name: slug,
      description: "House skill",
      source: "manual",
      houseSkill: slug,
      body: "",
      useCount: 0,
    } as never)
    .returning();
  const [popularThirdParty] = await f.db
    .insert(schema.skills)
    .values({
      orgId: f.org.id,
      slug: "popular-third-party",
      name: "popular-third-party",
      description: "Frequently used third-party skill",
      source: "custom",
      body: "1. Do third-party task.",
      useCount: 500,
    } as never)
    .returning();
  await f.db.insert(schema.agentSkills).values([
    { orgId: f.org.id, agentId: f.agent.id, skillId: houseRow?.id as string },
    { orgId: f.org.id, agentId: f.agent.id, skillId: popularThirdParty?.id as string },
  ]);

  expect(SKILLS_MAX_PER_AGENT).toBe(100);
  const resolved = await jobSkills(f.db, f.org.id, f.agent.id);
  expect(resolved.map((s) => s.slug)).toEqual([slug, "popular-third-party"]);
});

test("jobSkills keeps 75+ enabled skills including house, third-party, and user-installed skills with useCount 0", async () => {
  f = await setup({ chatTools: true });
  const houseSlugs = [...dougSkills().keys()].slice(0, 10);
  if (houseSlugs.length === 0) throw new Error("expected at least one test house skill");

  const skillRows: { id: string }[] = [];
  for (const slug of houseSlugs) {
    const [row] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug,
        name: slug,
        description: `House skill ${slug}`,
        source: "manual",
        houseSkill: slug,
        body: "",
        useCount: 0,
      } as never)
      .returning({ id: schema.skills.id });
    if (row) skillRows.push(row);
  }
  for (let i = 0; i < 65; i++) {
    const slug = `user-skill-${String(i).padStart(2, "0")}`;
    const [row] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug,
        name: slug,
        description: `Custom skill ${i}`,
        source: i < 55 ? "url" : "custom",
        body: `Body for ${slug}`,
        useCount: 0,
      } as never)
      .returning({ id: schema.skills.id });
    if (row) skillRows.push(row);
  }

  await f.db
    .insert(schema.agentSkills)
    .values(skillRows.map((row) => ({ orgId: f.org.id, agentId: f.agent.id, skillId: row.id })));

  const resolved = await jobSkills(f.db, f.org.id, f.agent.id);
  expect(resolved).toHaveLength(houseSlugs.length + 65);
  expect(resolved.map((s) => s.slug)).toContain("user-skill-64");
  expect(resolved.map((s) => s.slug)).toContain(String(houseSlugs[0]));
});

test("jobSkills appends bounded run_skill_script/read_skill_file index for house skills with files", async () => {
  f = await setup({ chatTools: true });
  const slugs = [...dougSkills().keys()];
  const withFilesSlug = slugs[0];
  const plainSlug = slugs[1];
  if (!withFilesSlug || !plainSlug) throw new Error("expected at least two test house skills");

  const extraFiles: Record<string, string> = {};
  for (let i = 0; i < 45; i++) {
    extraFiles[`scripts/sub/helper_${String(i).padStart(2, "0")}.py`] = `print(${i})`;
  }
  extraFiles["scripts/mix.py"] = "print('mix')";
  extraFiles["references/cadence.md"] = "# Cadence";

  const base = textsOfBundle(TEST_DOUG_TEAM_TEXTS);
  setDougTeamTexts({
    ...base,
    skillFiles: {
      [withFilesSlug]: extraFiles,
    },
  });

  try {
    const [rowWithFiles] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: withFilesSlug,
        name: withFilesSlug,
        description: "House skill with scripts",
        source: "manual",
        houseSkill: withFilesSlug,
        body: "",
        useCount: 0,
      } as never)
      .returning();
    const [rowPlain] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: plainSlug,
        name: plainSlug,
        description: "House skill without extra files",
        source: "manual",
        houseSkill: plainSlug,
        body: "",
        useCount: 0,
      } as never)
      .returning();
    await f.db.insert(schema.agentSkills).values([
      { orgId: f.org.id, agentId: f.agent.id, skillId: rowWithFiles?.id as string },
      { orgId: f.org.id, agentId: f.agent.id, skillId: rowPlain?.id as string },
    ]);

    const resolved = await jobSkills(f.db, f.org.id, f.agent.id);
    const withFilesBody = resolved.find((s) => s.slug === withFilesSlug)?.body ?? "";
    const plainBody = resolved.find((s) => s.slug === plainSlug)?.body ?? "";

    expect(withFilesBody).toContain("## Files in this skill");
    expect(withFilesBody).toContain("- scripts/mix.py (script: run with run_skill_script)");
    expect(withFilesBody).toContain("- references/cadence.md (reference: read with read_skill_file)");
    expect(withFilesBody).toContain("list with read_skill_file)");
    expect(withFilesBody.length).toBeLessThanOrEqual(60_000);

    expect(plainBody).toBe(dougSkills().get(plainSlug)?.body ?? "");
    expect(plainBody).not.toContain("## Files in this skill");

    // Repeated reads reuse the cached house file index; reloading house texts invalidates it automatically.
    const second = await jobSkills(f.db, f.org.id, f.agent.id);
    expect(second.find((s) => s.slug === withFilesSlug)?.body).toBe(withFilesBody);
    setDougTeamTexts(
      textsOfBundle({
        ...TEST_DOUG_TEAM_TEXTS,
        skillFiles: {
          [withFilesSlug]: { "scripts/fresh.py": "print('fresh')" },
        },
      }),
    );
    const reloaded = await jobSkills(f.db, f.org.id, f.agent.id);
    const reloadedBody = reloaded.find((s) => s.slug === withFilesSlug)?.body ?? "";
    expect(reloadedBody).toContain("- scripts/fresh.py (script: run with run_skill_script)");
    expect(reloadedBody).not.toContain("scripts/mix.py");
  } finally {
    setDougTeamTexts(textsOfBundle(TEST_DOUG_TEAM_TEXTS));
  }
});
