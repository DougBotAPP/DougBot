/**
 * A self-hosted server has no Doug team texts (docs/adr/doug-0063-protected-house-material.md §5): every business the
 * gallery shows still makes a team.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { BUSINESS_TEMPLATES, listTeamTemplates, RIGHT_HAND, undoTeam, useTeamTemplate } from "../src";
import { giveRightHandSkills } from "../src/right-hand-defaults";
import { dougTeamTexts, setDougTeamTexts } from "../src/doug-team/texts";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
const texts = dougTeamTexts();
beforeEach(() => setDougTeamTexts(null));
afterEach(async () => {
  setDougTeamTexts(texts);
  await f?.close();
});

describe("business templates without the Doug team's texts", () => {
  test("the right hand is given no house skill that would open empty", async () => {
    f = await setup({ rightHand: true });
    const hands = await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, RIGHT_HAND));
    expect(await giveRightHandSkills(f.db, f.org.id, hands[0]?.id ?? "")).toBe(0);
  });

  test("each card lists a real team and creating it works", async () => {
    f = await setup({ rightHand: true });
    const gallery = await listTeamTemplates({ db: f.db }, f.owner.id, f.org.id, "pt-BR");
    expect(gallery.map((t) => t.id)).toEqual([...BUSINESS_TEMPLATES]);
    for (const t of gallery) {
      expect(t.team.agents.length).toBeGreaterThan(1);
      expect(t.sub).toBe(t.team.agents.map((a) => a.role).join(" · "));
    }
    for (const id of BUSINESS_TEMPLATES) {
      const used = await useTeamTemplate({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, id, "pt-BR");
      expect({ id, state: used.state, error: used.error }).toEqual({ id, state: "created", error: null });
      const made = await f.db.select().from(schema.agents).where(eq(schema.agents.orgId, f.org.id));
      expect(made.filter((a) => !a.builtin && !a.archivedAt).every((a) => !a.houseTemplate)).toBe(true);
      await undoTeam({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, used.messageId);
    }
  }, 120_000);
});
