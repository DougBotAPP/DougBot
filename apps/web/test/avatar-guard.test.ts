import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "..", "src");
/** The dev-only component gallery shows avatars at every size and state on purpose. */
const GALLERY = join("pages", "GalleryPage.tsx");
const ALLOWED = [join("components", "AgentAvatar.tsx"), join("components", "AgentAvatarView.tsx"), GALLERY];
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".tsx") ? [path] : [];
  });

describe("every agent avatar goes through AgentAvatar", () => {
  test('no <Avatar kind="agent"> (or a dynamic kind) outside components/AgentAvatar.tsx', () => {
    const offenders = files(SRC)
      .filter((f) => !ALLOWED.some((allowed) => f.endsWith(allowed)))
      .flatMap((f) => {
        const text = readFileSync(f, "utf8");
        const hits = [...text.matchAll(/<Avatar\b[^>]*?\bkind=(?:"agent"|\{)/gs)];
        return hits.map((m) => `${relative(SRC, f)}:${text.slice(0, m.index).split("\n").length}`);
      });
    expect(offenders).toEqual([]);
  });
});
