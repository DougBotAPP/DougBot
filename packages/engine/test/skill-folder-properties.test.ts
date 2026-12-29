import { expect, test } from "bun:test";
import { forAll, int } from "@dougbot/ui/testing/property";
import { classifyFile, SKILL_LIMITS, skillOfFolderFiles, splitSkillFolder } from "../src/skills";

const data = new TextEncoder().encode("---\nname: demo\ndescription: A demo.\n---\n# Demo");
const file = (path: string) => ({ path, data });

test("f9d02040a5 — Finder metadata cannot consume the file allowance or change the top folder", async () => {
  for (const root of ["", "Demo/"]) {
    const files = [file(`${root}SKILL.md`), file(`${root}guide.txt`)];
    const expected = await skillOfFolderFiles(files);
    for (const directory of ["__MACOSX", `${root}.cache`, `${root}__MACOSX`]) {
      const extra = Array.from({ length: SKILL_LIMITS.maxFiles }, (_, i) => file(`${directory}/${i}.txt`));
      expect(await skillOfFolderFiles([...extra, ...files])).toEqual(expected);
    }
  }
});

test("7a1f5fe40d — an archive has one main document after case and separator normalization", () => {
  forAll(int(0, 127), (bits) => {
    const name = Array.from("skill.md", (c, i) => (bits & (1 << i) ? c.toUpperCase() : c)).join("");
    for (const prefix of ["", "Demo/"]) {
      const a = file(`${prefix}SKILL.md`);
      const b = file(`./${prefix.replace("/", "\\")}${name}`);
      expect(() => splitSkillFolder([a, b])).toThrow(/share the path/);
      expect(() => splitSkillFolder([b, a])).toThrow(/share the path/);
    }
  });
});

test("7a1f5fe40d — normalized attachment collisions fail before reading a skill", async () => {
  for (const prefix of ["", "Demo/"])
    for (const path of ["docs/one.md", "docs\\one.md"]) {
      await expect(
        skillOfFolderFiles([file(`${prefix}SKILL.md`), file(prefix + path), file(`${prefix}docs/one.md`)]),
      ).rejects.toMatchObject({ code: "skill.duplicate_path" });
    }
});

test("40217b5c0e — the text allowance includes scripts and excludes media, even at the boundary", async () => {
  const bytes = new Uint8Array(SKILL_LIMITS.maxBytes + 1);
  for (const ext of ["md", "py", "sh", "png", "mp4", "constructor"]) {
    const text = ["md", "py", "sh"].includes(ext);
    const path = `demo.${ext}`;
    expect(typeof classifyFile(path).mime).toBe("string");
    for (const delta of [0, 1]) {
      const body = bytes.subarray(0, SKILL_LIMITS.maxBytes - data.length + delta);
      const result = skillOfFolderFiles([file("SKILL.md"), { path, data: body }]);
      if (text && delta === 1) await expect(result).rejects.toMatchObject({ code: "skill.too_large" });
      else expect((await result).files[0]?.data).toBe(body);
    }
  }
});

test("metadata cannot crowd out a visible asset, and an oversized asset leaves room for later ones", async () => {
  const huge = new Uint8Array(SKILL_LIMITS.assetBytes + 1);
  for (const delta of [-1, 0, 1]) {
    const bytes = huge.subarray(0, SKILL_LIMITS.assetBytes + delta);
    const { files } = await skillOfFolderFiles([
      file("SKILL.md"),
      { path: ".cache/preview.jpg", data: huge.subarray(0, SKILL_LIMITS.assetBytes) },
      { path: "video.mp4", data: bytes },
      { path: "dot.png", data: huge.subarray(0, 1) },
    ]);
    expect(files.map((f) => f.data.length)).toEqual([delta > 0 ? 0 : bytes.length, delta === 0 ? 0 : 1]);
  }
});
