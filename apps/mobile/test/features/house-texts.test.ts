import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

/**
 * The phone says why the house's texts are away wherever it says an agent is from the Doug team
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): that line is read in one place, which knows.
 */

const SRC = join(import.meta.dir, "../../src");
const files = [...new Glob("**/*.tsx").scanSync(SRC)];
const read = (f: string) => readFileSync(join(SRC, f), "utf8");

describe("an agent from the house's material, on the phone", () => {
  test("no screen says whose its instructions are without asking whether they are here", () => {
    const saying = files.filter((f) => read(f).includes('"agent.houseInstructions"'));
    expect(saying).toEqual(["features/agents/HouseTexts.tsx"]);
  });

  test("its screens, its profile and Conversas carry the away words", () => {
    for (const f of ["InstructionsScreen", "AgentInfoSheet", "AgentSettingsScreen", "AgentProfileScreen"])
      expect(read(`features/agents/${f}.tsx`)).toContain("useHouseLine(");
    expect(read("features/agents/AgentProfileScreen.tsx")).toContain("<HouseAwayNote");
    expect(read("features/chats/ChatsScreen.tsx")).toContain("<HouseTextsNotice");
    // The lab's list keeps what is wrong inside "Hoje".
    expect(read("features/chats/StoppedLine.tsx")).toContain("<HouseTextsNotice flush");
  });
});
