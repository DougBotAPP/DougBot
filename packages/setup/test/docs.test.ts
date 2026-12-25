import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const REPO = join(import.meta.dir, "../../..");
const read = (file: string) => readFileSync(join(REPO, file), "utf8");
/** A file as running prose: a comment's "#" and its line breaks left out. */
const flat = (text: string) => text.replace(/^[ \t]*# ?/gm, "").replace(/\s+/g, " ");

/* The package isn't published to npm: a guide that runs it with npx hands a person a command that fails. */
test("no guide runs the setup with npx: the way in is the installer", () => {
  const guides = [
    "README.md",
    "SELF_HOSTING.md",
    "CONTRIBUTING.md",
    "docs/self-host-convidados.md",
    "packages/setup/README.md",
    "install.sh",
    ...[...new Glob("packages/i18n/src/help/pages.*.ts").scanSync(REPO)].sort(),
  ];
  for (const file of guides) {
    // npx may run other people's tools (the MCP inspector, mcp-remote), never this setup.
    const npx = read(file)
      .split("\n")
      .filter(
        (line) => /\bnpx\b/.test(line) && !line.includes("@modelcontextprotocol/") && !line.includes("mcp-remote"),
      );
    expect([file, npx]).toEqual([file, []]);
  }
  expect(flat(read("packages/setup/README.md"))).toContain("This package isn't published to npm.");
  // Where "npx …" was once swapped for the installer's command, the words around it still asked for Node.js.
  expect(flat(read("SELF_HOSTING.md"))).not.toMatch(/Node\.js 18 or newer,? [`(]*curl|\| sh` in an empty directory/);
});
