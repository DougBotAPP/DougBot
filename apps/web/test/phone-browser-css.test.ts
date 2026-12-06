import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

// Rules 54 to 56 of ui-polish: the phone's browser.
describe("the phone's browser", () => {
  test("a conversation's name is dropped for a narrow header only beside a docked pane on a wide window", () => {
    const lab = read("apps/web/src/lab.css");
    const at = lab.indexOf("@container lab-head (max-width: 400px)");
    expect(at).toBeGreaterThan(0);
    expect(lab.slice(0, at).trimEnd()).toEndWith("@media (min-width: 761px) {");
    // On a phone the name wraps in its pill.
    expect(lab).toMatch(/\.lab-head__name \{[^}]*white-space: normal;/);
  });

  test("the tab bar's end places stand 8 inside its round caps, the pill under the chosen one with them", () => {
    const vidro = read("packages/ui/src/styles/vidro.css");
    expect(vidro).toMatch(/\n\.ac-tabbar__capsule \{[^}]*padding: 4px var\(--space-2\);/);
    expect(vidro).toMatch(/\n\.ac-tabbar__indicator \{[^}]*left: var\(--space-2\);/);
    expect(vidro).toContain("width: calc((100% - 2 * var(--space-2)) / var(--tab-count, 5));");
  });

  test("a live file's page ends above the tab bar, its versions' Salvar versão with it", () => {
    const vidro = read("packages/ui/src/styles/vidro.css");
    expect(vidro).toMatch(
      /\n {2}\[data-theme\] \.shell:has\(\.vd-tabbar\) \.shell__main:is\(:not\(\.shell__main--chat\), \.lf-main\) \{\s*padding-bottom: var\(--vd-tabbar-room\);/,
    );
    expect(read("apps/web/src/routes/org.$orgId.drive_.$fileId.tsx")).toContain("shell__main--chat lf-main");
  });

  test("a panel's page puts its head's controls before the ×", () => {
    const threads = read("apps/web/src/components/threads/threads.css");
    expect(threads).toMatch(/\.thread-panel--wide :is\(\.lab-prof__acts, \.agf-top\) \{\s*margin-inline-end:/);
  });
});
