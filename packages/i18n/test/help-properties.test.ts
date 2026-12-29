import { expect, test } from "bun:test";
import { HELP, type HelpDocument, helpInline, INSTALL_PAGE } from "../src/help";
import { STRINGS } from "../src/index";
import { at, leaves } from "./leaves";
import { unplainLeaves } from "./plain-marks";

function prose(doc: HelpDocument | undefined, id: string) {
  const section = doc?.sections.find((s) => s.id === id);
  if (!section) throw new Error(`Missing #${id} in ${doc?.title}`);
  return leaves(section.blocks).flatMap(([, line]) => helpInline(String(line)));
}

for (const [locale, pages] of Object.entries(HELP)) {
  test(`${locale}: the approval rules identify the actual controls under the right headings (6e3b46e512)`, () => {
    const words = STRINGS[locale as keyof typeof STRINGS];
    for (const [id, keys] of Object.entries({
      always: ["approval.always.button", "approval.always.routine", "agentPage.tabs.access"],
      who: ["permissions.approve_actions.title", "approvalCover.title"],
    })) {
      const labels = prose(pages.approvals, id)
        .filter((p) => p.kind === "bold")
        .map((p) => p.text);
      for (const key of keys) expect(labels).toContain(String(at(words, key) ?? at(STRINGS.en, key)));
    }
  });

  test(`${locale}: the installer link and the entire sender survive inline markup (3e04775a8a)`, () => {
    const download = prose(pages["run-on-your-computer"], "download");
    expect(download.some((p) => p.kind === "link" && p.href === `/help/${INSTALL_PAGE}`)).toBe(true);
    const email = prose(pages[INSTALL_PAGE], "email").filter((p) => p.text.includes("ping@"));
    expect(email).toEqual([{ kind: "code", text: expect.stringMatching(/^ping@<[^<>]+>$/) }]);
  });

  test(`${locale}: the app instructions agree on the MCP name and user scope (5a7151a0c7, 50136f8fc2)`, () => {
    const commands = prose(pages["apps-de-ia"], "connect")
      .filter((p) => p.kind === "code")
      .map((p) => p.text);
    const desktop = commands.find((c) => c.includes("mcp-remote"));
    expect(Object.keys(JSON.parse(`{${desktop}}`))).toEqual(["doug"]);
    expect(commands).toContain("/mcp auth doug");
    expect(commands).toContainEqual(expect.stringMatching(/^gemini mcp add --transport http doug <.+>$/));
    expect(commands).toContainEqual(expect.stringMatching(/^claude mcp add --transport http --scope user doug <.+>$/));
  });

  test(`${locale}: reset and uninstall name the runner home separately (bb4f2528a7)`, () => {
    const blocks = pages["run-on-your-computer"]?.sections.find((s) => s.id === "uninstall")?.blocks;
    for (const list of [true, false]) {
      const lines = leaves(blocks?.filter((b) => (typeof b !== "string" && "list" in b) === list));
      expect(lines.flatMap(([, line]) => helpInline(String(line)))).toContainEqual({
        kind: "code",
        text: ".dougbot-runner",
      });
    }
  });

  test(`${locale}: the queue lists memory examples and help prose keeps plain punctuation (9fb8f6e76f, d1a6da9031, 81fb38b267)`, () => {
    const line = prose(pages.computers, "line")
      .map((p) => p.text)
      .join("");
    for (const gb of [4, 8]) expect(line).toMatch(new RegExp(`${gb}\\s*(GB|Go|ГБ)`));
    expect(unplainLeaves(pages)).toEqual([]);
  });
}
