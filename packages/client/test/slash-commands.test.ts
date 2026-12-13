import { describe, expect, test } from "bun:test";
import {
  COMPOSER_SLASH_COMMANDS,
  detectSkillTrigger,
  isCurrencyAmountQuery,
  parseChatCommand,
  rankSlashCommands,
} from "../src/lib/slash-commands";

describe("composer slash commands and skill autocomplete trigger", () => {
  test("catalog includes all ported commands and omits /logout", () => {
    const ids = COMPOSER_SLASH_COMMANDS.map((c) => c.id);
    expect(ids).toEqual([
      "new",
      "compact",
      "autocompact",
      "context",
      "skill",
      "reload-skills",
      "fast",
      "model",
      "effort",
      "mcp",
      "watch",
      "clear",
      "side",
      "usage",
      "cost",
      "goal",
      "bug",
    ]);
    expect(ids).not.toContain("logout");
  });

  test("rankSlashCommands matches command names, aliases, and Portuguese/English keywords", () => {
    const searchable = COMPOSER_SLASH_COMMANDS.map((c) => ({
      key: c.id,
      label: c.command,
      aliases: c.aliases,
      keywords: c.keywords,
    }));
    expect(rankSlashCommands(searchable, "new")[0]?.key).toBe("new");
    expect(rankSlashCommands(searchable, "nova")[0]?.key).toBe("new");
    expect(rankSlashCommands(searchable, "compact")[0]?.key).toBe("compact");
    expect(rankSlashCommands(searchable, "/btw")[0]?.key).toBe("side");
    expect(rankSlashCommands(searchable, "reload-plugins")[0]?.key).toBe("reload-skills");
    expect(rankSlashCommands(searchable, "usage-limits")[0]?.key).toBe("usage");
    expect(rankSlashCommands(searchable, "clear")[0]?.key).toBe("clear");
    expect(rankSlashCommands(searchable, "feedback")[0]?.key).toBe("bug");
    expect(rankSlashCommands(searchable, "")).toHaveLength(COMPOSER_SLASH_COMMANDS.length);
  });

  test("parseChatCommand parses commands, aliases, hyphenated commands, and /skill:<slug>", () => {
    expect(parseChatCommand("  /compact preserve errors ")).toEqual({
      command: "compact",
      arg: "preserve errors",
      raw: "compact",
    });
    expect(parseChatCommand("/autocompact 200k")).toEqual({
      command: "autocompact",
      arg: "200k",
      raw: "autocompact",
    });
    expect(parseChatCommand("/skill:Deploy-Check run on staging")).toEqual({
      command: "skill",
      skillSlug: "deploy-check",
      arg: "run on staging",
      raw: "skill:Deploy-Check",
    });
    expect(parseChatCommand("/reload-plugins")).toEqual({
      command: "reload-skills",
      arg: "",
      raw: "reload-plugins",
    });
    expect(parseChatCommand("/btw why did tests fail?")).toEqual({
      command: "side",
      arg: "why did tests fail?",
      raw: "btw",
    });
    expect(parseChatCommand("/new")).toEqual({ command: "new", arg: "", raw: "new" });
    expect(parseChatCommand("/new começar do zero")).toEqual({
      command: "new",
      arg: "começar do zero",
      raw: "new",
    });
    expect(parseChatCommand("/nova")).toEqual({ command: "new", arg: "", raw: "nova" });
    expect(parseChatCommand("/clear")).toEqual({ command: "clear", arg: "", raw: "clear" });
    expect(parseChatCommand("/usage-limits")).toEqual({ command: "usage", arg: "", raw: "usage-limits" });
    expect(parseChatCommand("/feedback button broken")).toEqual({
      command: "bug",
      arg: "button broken",
      raw: "feedback",
    });
    expect(parseChatCommand("/logout")).toBeNull();
    expect(parseChatCommand("/mission Build page")).toBeNull();
    expect(parseChatCommand("hello /compact")).toBeNull();
  });

  test("currency guard and detectSkillTrigger handle $skill and /skill: triggers", () => {
    expect(isCurrencyAmountQuery("50")).toBe(true);
    expect(isCurrencyAmountQuery("10k")).toBe(true);
    expect(isCurrencyAmountQuery("9.99")).toBe(true);
    expect(isCurrencyAmountQuery("5-10")).toBe(true);
    expect(isCurrencyAmountQuery("20/month")).toBe(true);
    expect(isCurrencyAmountQuery("seo-audit")).toBe(false);
    expect(isCurrencyAmountQuery("")).toBe(false);

    expect(detectSkillTrigger("/skill:dep", 10)).toEqual({ mode: "slash", start: 0, end: 10, query: "dep" });
    expect(detectSkillTrigger("run $seo", 8)).toEqual({ mode: "dollar", start: 4, end: 8, query: "seo" });
    expect(detectSkillTrigger("check ($qa", 10)).toEqual({ mode: "dollar", start: 7, end: 10, query: "qa" });
    expect(detectSkillTrigger("$", 1)).toEqual({ mode: "dollar", start: 0, end: 1, query: "" });

    expect(detectSkillTrigger("costs $50", 9)).toBeNull();
    expect(detectSkillTrigger("budget $10k", 11)).toBeNull();
    expect(detectSkillTrigger("price $5-10", 11)).toBeNull();
    expect(detectSkillTrigger("plan $20/month", 14)).toBeNull();
    expect(detectSkillTrigger("R$100", 5)).toBeNull();
  });
});
