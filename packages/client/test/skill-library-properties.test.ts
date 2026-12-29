import { expect, test } from "bun:test";
import { array, forAll, int } from "@dougbot/ui/testing/property";
import { createApiClient } from "../src/index";
import { skillUpdateRows, skillUpdateState } from "../src/lib/action-cards";
import { searchSkills, skillSourceKey, skillsToGive } from "../src/lib/skills";

test("54c2b0d98b, f55f7fab36 — suggestions respect ownership, prior selection and the name-only filter", () => {
  forAll(array(int(0, 23)), (values) => {
    const skills = values.map((n, i) => ({
      id: String(i),
      ownerUserId: [null, "me", "other"][n % 3] ?? null,
      name: n & 4 ? "CAFÉ" : "tea",
      description: n & 8 ? "café" : "milk",
    }));
    const selected = new Set(skills.filter((_, i) => i % 2 === 1).map((s) => s.id));
    for (const prior of [undefined, selected]) {
      const allowed = skills.filter((s) => s.ownerUserId !== "other" || prior?.has(s.id));
      const offered = skillsToGive(skills, "me", prior);
      expect(offered).toEqual(allowed);
      expect(searchSkills(offered, "  cafe  ", { nameOnly: true })).toEqual(allowed.filter((s) => s.name === "CAFÉ"));
      expect(searchSkills(offered, "CAFE")).toEqual(
        allowed.filter((s) => s.name === "CAFÉ" || s.description === "café"),
      );
      expect(searchSkills(offered, " ")).toBe(offered);
    }
  });
});

test("c4c041c422 — GitHub attribution follows the host, never a path or a similar name", () => {
  for (const host of [
    "github.com",
    "GitHub.COM",
    "api.github.com",
    "github.com:443",
    "notgithub.com",
    "github.com.example.com",
    "example.org",
  ]) {
    for (const path of ["", "/team/repo", "/github.com/team/repo", "?ref=github.com"]) {
      const sourceUrl = `https://${host}${path}`;
      const github = ["github.com", "api.github.com"].includes(new URL(sourceUrl).hostname);
      expect(skillSourceKey({ source: "url", sourceUrl })).toBe(github ? "github" : "url");
      expect(skillSourceKey({ source: "url", sourceUrl, house: true })).toBe("house");
    }
  }
});

test("the usage transport distinguishes unsupported servers from an empty list and failures", async () => {
  for (const status of [200, 403, 404, 500]) {
    const api = createApiClient({
      fetch: async (url) => {
        expect(url).toBe("/api/app/organizations/org/skill-usage");
        return Response.json(status === 200 ? { usage: [] } : { error: { code: "err", message: "error" } }, { status });
      },
    });
    const result = api.skills.usage?.("org");
    if (status === 200 || status === 404) await expect(result).resolves.toEqual(status === 200 ? [] : null);
    else await expect(result).rejects.toMatchObject({ status });
  }
});

test("update cards preserve order, duplicate IDs and missing rows across library replacements", () => {
  forAll(array(int(0, 8), { max: 100 }), (values) => {
    const library = values.map((n, i) => ({
      id: String(n),
      name: `S${i}`,
      checkedAt: n % 2 ? "2" : null,
      pendingUpdate: i % 3 === 0 ? { scripts: ["a.sh"], at: "1", dismissed: false } : null,
    }));
    const ids = ["0", "3", "missing", "3", "7", "8"];
    for (const list of [library, library, [...library].reverse(), undefined]) {
      const rows = ids.map((id) => {
        const skill = list?.find((s) => s.id === id);
        return { id, name: skill?.name ?? "", state: skillUpdateState(skill, "1") };
      });
      const next = rows.find((r) => r.state === "waiting") ?? rows.find((r) => r.state === "open");
      expect(skillUpdateRows(ids, list, "1")).toEqual({
        rows,
        names: rows
          .filter((r) => r.name)
          .map((r) => r.name)
          .join(", "),
        next,
      });
    }
  });
});
