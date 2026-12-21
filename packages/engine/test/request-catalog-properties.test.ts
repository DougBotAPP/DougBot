import { expect, test } from "bun:test";
import {
  createFeedbackToolSource,
  createWebToolSource,
  directPageLookup,
  exposedToolName,
  type ToolContext,
} from "../src";
import { SKILL_BLURB_MAX, skillBlurb } from "../src/context";
import {
  apiToolSchema,
  compactSchema,
  deferrableGroups,
  directoryRole,
  fullCompactSchema,
  PAGE_TOOLS,
  presentTools,
  promptGroupLabel,
  shortGroupLabel,
  withoutDirectories,
} from "../src/tools/directory";

test("79702f5f28 687497144c: long unbroken skill descriptions end on complete characters", () => {
  for (const point of ["🎼", "𐀀", "🧰", "⏰", "件"]) {
    for (let n = SKILL_BLURB_MAX - 5; n <= SKILL_BLURB_MAX + 1; n++) {
      const prefix = "字".repeat(n);
      const full = prefix + point + "語".repeat(12);
      const short = skillBlurb(full);
      expect(short).toEndWith("…");
      const kept = short.slice(0, -1);
      expect(full.startsWith(kept)).toBe(true);
      expect(Buffer.from(short).toString()).toBe(short);
      expect(short.length).toBeLessThanOrEqual(SKILL_BLURB_MAX);
      expect(short.length + (Array.from(full.slice(kept.length))[0]?.length ?? 0)).toBeGreaterThan(SKILL_BLURB_MAX);
    }
  }
});

test("87c4d98720: a polite introduction preserves direct reading and every reason to take the ordinary path", async () => {
  const web = await createWebToolSource().tools({} as ToolContext);
  const page = "https://www.postgresql.org/docs/current/limits.html";
  const missing = web.filter((t) => t.name !== "web_fetch");
  const introductions = [
    "Por favor, ",
    "Olá! ",
    "Oi, ",
    "Bom dia, por favor, ",
    "Boa tarde! ",
    "Boa noite. ",
    "Preciso do seguinte. ",
    "Preciso do seguinte:\n",
    "Please ",
    "Hi, ",
    "Hello! Please ",
    "Good morning, ",
  ];
  for (const read of ["Leia", "Consulte", "Check", "Read", "Use web_fetch para ler"]) {
    const body = `${read} ${page} Qual o limite em bytes? Cite o texto.`;
    for (const prefix of introductions) {
      const request = `@dev ${prefix}${body}`;
      expect(directPageLookup(request, web)).toBe(true);
      expect(directPageLookup(request, missing)).toBe(false);
      for (const action of [
        " Crie um lembrete.",
        " Send the answer.",
        " Confira o terminal.",
        " Não leia o site.",
        " Consulte a wiki.",
        " Compare com o Drive.",
      ]) {
        expect(directPageLookup(request + action, web)).toBe(false);
      }
      for (const extra of ["Não ", "Do not ", "Evite: ", "Salve o arquivo. ", "Bia disse: ", "@bia "]) {
        expect(directPageLookup(prefix + extra + body, web)).toBe(false);
      }
    }
  }
});

test("587cc16f32: long connector names never overstate or understate the number of hidden tools", async () => {
  const [tool] = await createWebToolSource().tools({} as ToolContext);
  if (!tool) throw Error("missing reader");
  for (const width of [22, 38, 48, 52, 60, 64]) {
    const group = Array.from({ length: 45 }, (_, i) => ({
      ...tool,
      connectionId: "crm",
      scope: "custom:read",
      name: exposedToolName("crm", String(i).padStart(width - 4, "a")),
    }));
    for (const n of [1, 2, 3, 4, 5, 8, 14, 41, 45]) {
      const selected = group.slice(0, n);
      const listed = presentTools(selected, undefined, []);
      const find = listed.find((t) => t.name === "find_tools");
      if (!find) throw Error("missing directory");
      const hint = find.description.split(" Catalog: ")[1]?.slice(0, -1);
      expect(hint).toBeDefined();
      const names = /\{([^}]+)\}/.exec(hint ?? "")?.[1]?.split(",") ?? [];
      const omitted = names.at(-1)?.startsWith("+") ? Number(names.pop()?.slice(1)) : 0;
      expect(omitted).toBeGreaterThanOrEqual(0);
      expect(hint).not.toContain(",+0}");
      expect(names).toEqual(selected.slice(0, n - omitted).map((t) => t.name));
      expect(names.length).toBeGreaterThan(0);
      expect(hint?.length).toBeLessThanOrEqual(160);
      expect(withoutDirectories(listed)).toEqual(selected);
    }
  }
});

test("0de58de528: feedback stays discoverable without adding the whole group description to short prompts", async () => {
  const feedback = await createFeedbackToolSource({ to: "feedback@example.com", version: "test" }).tools(
    {} as ToolContext,
  );
  expect(feedback).toHaveLength(2);
  for (const selection of [feedback, feedback.slice(0, 1), feedback.slice(1)]) {
    const [group] = deferrableGroups(selection);
    if (!group) throw Error("missing feedback group");
    expect(group.label).toContain("feedback");
    expect(shortGroupLabel(group.label)).toBe("More");
    expect(promptGroupLabel(group.label)).toBe("More of the conversation");
    for (const mode of [[], [PAGE_TOOLS]]) {
      const shown = presentTools(selection, undefined, mode);
      const role = directoryRole(shown.find((t) => t.name === "find_tools"));
      expect(role?.tools).toEqual(selection);
      expect(withoutDirectories(shown)).toEqual(selection);
    }
  }
});

test("587cc16f32: schema compression treats input examples and literal constraints as data", () => {
  const literal = { additionalProperties: false, minLength: 0, maxLength: 9000, description: "🌍".repeat(160) };
  for (const field of ["examples", "default", "enum", "const"]) {
    const value = ["examples", "enum"].includes(field) ? [literal] : literal;
    const original = {
      type: "object",
      properties: { description: { type: "string", minLength: 1, maxLength: 8000 } },
      [field]: value,
      required: ["description"],
      additionalProperties: false,
    };
    const before = JSON.stringify(original);
    for (const simplified of [
      apiToolSchema(original),
      JSON.parse(compactSchema(original)),
      JSON.parse(fullCompactSchema(original)),
    ]) {
      expect(simplified[field]).toEqual(value);
      expect(simplified.properties).toEqual({ description: { type: "string" } });
      expect(simplified.required).toEqual(["description"]);
    }
    expect(JSON.stringify(original)).toBe(before);
  }
});

test("778170d8d1: page questions retain complete discovery and approval guidance without unrelated tool previews", async () => {
  const ctx = {} as ToolContext;
  const web = await createWebToolSource().tools(ctx);
  const feedback = await createFeedbackToolSource({ to: "feedback@example.com", version: "test" }).tools(ctx);
  for (const granted of [
    [...web, ...feedback],
    [...feedback, ...web],
  ]) {
    for (const groups of [[], [PAGE_TOOLS], [PAGE_TOOLS, "drive"]]) {
      const shown = presentTools(granted, undefined, groups);
      const find = shown.find((t) => t.name === "find_tools");
      if (!find) throw Error("missing directory");
      expect(shown.map((t) => t.name)).toContain("web_fetch");
      expect(find.description.includes(" Catalog:")).toBe(!groups.includes(PAGE_TOOLS));
      expect(find.description).toContain("approval");
      expect(shown.find((t) => t.name === "use_tool")?.description).toContain("permissions");
      expect(
        withoutDirectories(shown)
          .map((t) => t.name)
          .sort(),
      ).toEqual(granted.map((t) => t.name).sort());
      const result = await find.execute({ queries: feedback.map((t) => t.name) }, ctx);
      for (const t of feedback) expect(result.content).toContain(t.name);
      expect(result.content).toContain("asks a person's approval");
    }
  }
});
