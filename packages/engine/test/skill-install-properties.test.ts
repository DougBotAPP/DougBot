import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { ForbiddenError, NotFoundError } from "../src/errors";
import { setSkillAutoUpdate, undoSkillUpdate } from "../src/skill-updates";
import { loadSkill, saveSkill, setSkillLocked } from "../src/skills";
import { addMember, type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const install = (f: Fixture) =>
  saveSkill({ db: f.db, blobs: f.artifactDeps.blobs }, f.owner.id, f.org.id, {
    name: "daily-notes",
    description: "Summarize daily notes.",
    body: "Summarize.",
    metadata: {},
    source: "manual",
  });

test("cea31beadc: only an unedited link installation with a URL may turn on updates, any source can turn them off", async () => {
  const f = await setup();
  const { id } = await install(f);
  const { db, org, owner } = f;
  for (const source of ["manual", "url", "upload"] as const) {
    for (const sourceUrl of [null, "", "https://example.test/skill"]) {
      for (const on of [true, false]) {
        await db
          .update(schema.skills)
          .set({ source, sourceUrl, autoUpdate: !on, autoUpdateUserId: on ? null : owner.id })
          .where(eq(schema.skills.id, id));
        const change = setSkillAutoUpdate(db, owner.id, org.id, id, on);
        const allowed = source === "url" && Boolean(sourceUrl);
        if (on && !allowed) await expect(change).rejects.toMatchObject({ code: "skill.no_link" });
        else await change;
        const row = await loadSkill(db, org.id, id);
        expect(row.autoUpdate).toBe(on && allowed);
        expect(row.autoUpdateUserId).toBe(on && allowed ? owner.id : null);
      }
    }
  }
});

test("16effa4918: skill locks follow personal ownership first, then team management or edit access to the authoring agent", async () => {
  const f = await setup();
  const { db, org, owner, agent } = f;
  const { id } = await install(f);
  const author = await addMember(db, org.id, "member", "author");
  const editor = await addMember(db, org.id, "member", "editor");
  const other = await addMember(db, org.id, "member", "other");
  await db
    .update(schema.agents)
    .set({ ownerUserId: author.id, editorUserIds: [editor.id] })
    .where(eq(schema.agents.id, agent.id));
  for (const ownerUserId of [null, other.id]) {
    for (const origin of ["agent", "person"]) {
      for (const ownerAgentId of origin === "agent" ? [agent.id, null] : [null]) {
        for (const actor of [author, editor, owner, other]) {
          for (const locked of [true, false]) {
            await db
              .update(schema.skills)
              .set({ origin, ownerAgentId, ownerUserId, locked: !locked })
              .where(eq(schema.skills.id, id));
            const change = setSkillLocked(db, actor.id, org.id, id, locked);
            const allowed = ownerUserId
              ? actor.id === ownerUserId
              : actor === owner || (ownerAgentId === agent.id && (actor === author || actor === editor));
            if (allowed) await change;
            else await expect(change).rejects.toBeInstanceOf(ownerUserId ? NotFoundError : ForbiddenError);
            expect((await loadSkill(db, org.id, id)).locked).toBe(allowed ? locked : !locked);
          }
        }
      }
    }
  }
});

test("20608a5c7e: undo restores the prior link state and marks only the latest active agent change", async () => {
  const f = await setup();
  const { db, org, agent, owner } = f;
  const deps = { db, blobs: f.artifactDeps.blobs };
  const { id } = await install(f);
  const at = new Date(0).toISOString();
  for (const edited of [true, false]) {
    for (const linked of [true, false]) {
      const old = await loadSkill(db, org.id, id);
      const from = { version: old.version, body: old.body, description: old.description, metadata: old.metadata };
      const base = { body: "Original", description: old.description, at };
      const prior = { edited, linkBase: linked && edited ? base : null };
      const version = old.version + 1;
      const body = `Edit ${version}`;
      await db
        .update(schema.skills)
        .set({
          version,
          body,
          source: linked ? "url" : "manual",
          editedSinceSource: true,
          linkBase: linked ? base : null,
          lastUpdate: { from, version, at, prior, agentId: agent.id },
        })
        .where(eq(schema.skills.id, id));
      const actions = await db
        .insert(schema.agentActions)
        .values(
          [0, 1, 2].map((i) => ({
            orgId: org.id,
            agentId: agent.id,
            channelId: f.general.id,
            kind: "skill.updated",
            targetType: "skill",
            targetId: id,
            before: { body: old.body },
            after: { body },
            createdAt: new Date((version * 3 + i) * 1000),
            undoableUntil: new Date(Date.now() + 60000),
            undoneAt: i === 2 ? new Date() : null,
          })),
        )
        .returning();
      const restored = await undoSkillUpdate(deps, owner.id, org.id, id);
      const row = await loadSkill(db, org.id, id);
      expect(row).toMatchObject({
        body: from.body,
        description: from.description,
        version: version + 1,
        editedSinceSource: edited,
        linkBase: prior.linkBase,
        lastUpdate: null,
      });
      const history = new Map(restored.changes.map((c) => [c.id, c.undone]));
      expect(actions.map((a) => history.get(a.id))).toEqual([false, true, true]);
      await expect(undoSkillUpdate(deps, owner.id, org.id, id)).rejects.toMatchObject({
        code: "skill.nothing_to_undo",
      });
    }
  }
});
