import { expect, test } from "bun:test";
import { en, resources } from "@dougbot/i18n";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import i18next from "i18next";
import { appNameOf, toolKey } from "../src/lib/tool-labels";
import { bySubject, partsOf, reviewDecisions, reviewTool, subjectLabel, toolName } from "../src/lib/tool-review";

function translate(lng: string) {
  const i = i18next.createInstance();
  void i.init({ lng, resources, fallbackLng: "en", initAsync: false, interpolation: { escapeValue: false } });
  return i.t.bind(i);
}

test("83f16039b8 0a0e1d9166: only registered brands are removed from a catalog key", () => {
  for (const prefix of ["constructor", "Constructor", "CONSTRUCTOR", "con_struct_or", "con-structor"]) {
    expect(appNameOf(prefix)).toBeNull();
    for (const name of ["create_issue", "list_tickets", "delete_user"]) {
      for (const before of ["", "mcp__"]) {
        const key = toolKey(`${before}${prefix}_${name}`);
        expect(key.app).toBeNull();
        expect(key.key).toEndWith(name);
        expect(key.key).not.toBe(name);
      }
    }
  }
});

test("0a0e1d9166 79c1f54440: a missing noun cannot be inherited from the translation object", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    for (const name of ["list_constructor", "get_constructor", "constructor_create_ticket", "list_constructors"]) {
      const parts = partsOf(name);
      expect(toolName(t, parts, name).toLowerCase()).toContain("constructor");
      expect(subjectLabel(t, parts.subject)).toBe("Constructor");
    }
  }
});

test("83f16039b8: unchanged access survives serialization when the tool shares a name with an inherited key", () => {
  const t = translate("en");
  for (const name of Object.getOwnPropertyNames(Object.prototype)) {
    for (const pending of [true, false]) {
      const tool = reviewTool(t, {
        name,
        access: "approval",
        pending,
        label: "Label",
        description: name,
        firstSeenAt: "",
        readOnlyHint: null,
      });
      for (const levels of [{}, { [name]: "off" as const }]) {
        const [result] = reviewDecisions([tool], levels, new Set());
        expect(JSON.parse(JSON.stringify(result))).toEqual({
          name,
          access: Object.hasOwn(levels, name) ? "off" : "approval",
          label: "Label",
          confirmed: !pending,
        });
      }
    }
  }
});

test("dbed6d0787 0a0e1d9166: grouping the complete catalog keeps each tool once in input order within its subject", () => {
  const t = translate("pt-BR");
  const all = Object.keys(en.toolNames.label).map((name) => ({ name, subject: partsOf(name).subject }));
  for (const tools of [all, [...all].reverse()]) {
    const groups = bySubject(t, tools);
    expect(groups.flatMap((g) => g.tools)).toHaveLength(all.length);
    expect(groups.map((g) => g.subject).sort()).toEqual([...new Set(all.map((x) => x.subject))].sort());
    for (const g of groups) expect(g.tools).toEqual(tools.filter((x) => x.subject === g.subject));
  }
});

test("0a0e1d9166 79c1f54440: split app names and repeated account prefixes preserve each catalog key", () => {
  for (const [prefix, app] of [
    ["google_Drive", "Google Drive"],
    ["mcp__GIT_HUB", "GitHub"],
    ["microsoft_teams", "Microsoft Teams"],
    ["mcp__go_ogle_docs", "Google Docs"],
    ["stripe_2", "Stripe"],
    ["ONE_DRIVE_ONEDRIVE", "OneDrive"],
  ] as const) {
    for (const key of Object.keys(en.toolNames.label)) {
      expect(toolKey(`${prefix}_${key}`)).toEqual({ app, key });
    }
  }
});

// cb969b4491, 83f16039b8. A refresh can tighten the allowed levels after a choice was made.
test("a refreshed restriction never submits an obsolete choice or changes another tool", () => {
  const t = translate("en");
  for (const name of ["ordinary", ...Object.getOwnPropertyNames(Object.prototype)]) {
    for (const access of ["read", "write", "approval", "off"] as const) {
      const row = reviewTool(t, {
        name,
        access,
        sensitive: true,
        pending: true,
        label: name,
        description: "",
        firstSeenAt: "",
        readOnlyHint: true,
      });
      const sibling = { ...row, name: "sibling", level: "off" as const };
      for (const choice of ["read", "write", "approval", "off"] as const) {
        const levels = { [name]: choice };
        const decisions = reviewDecisions([row, sibling], levels, new Set([name]));
        expect(decisions.map((x) => [x.name, x.access, x.confirmed])).toEqual([
          [name, choice === "off" || choice === "approval" ? choice : access === "off" ? "off" : "approval", true],
          ["sibling", "off", false],
        ]);
        expect(levels[name]).toBe(choice);
      }
    }
  }
});
