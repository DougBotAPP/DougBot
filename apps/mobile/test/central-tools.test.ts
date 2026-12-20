import { describe, expect, test } from "bun:test";
import type { CentralCouncil, CouncilMember } from "@dougbot/client";
import { addDays, viewRange } from "@dougbot/client/lib/calendar";
import { centralDayView } from "@dougbot/client/lib/central-day-view";
import { clockAt, toYmd } from "@dougbot/client/lib/format";
import {
  activeCouncil,
  blankCouncil,
  councilInput,
  councilOptions,
  councilView,
  crossesWorkspaces,
  currentDraft,
  editQuestion,
  QUESTION_LIMIT,
  toggleMember,
} from "../src/features/doug-central/council-view";
import { centralLayout } from "../src/features/doug-central/layout";
import { workspaceHref } from "../src/features/doug-central/logic";
import { agent, at, translator } from "./features/fixtures";

const member = (orgId: string, id: string, name: string, model = "Sonnet"): CouncilMember => {
  const a = agent({ id, name, model });
  return { orgId, agentId: a.id, name: a.name, model, role: a.role };
};
const rosa = member("acme", "rosa", "ROSA");
const joao = member("acme", "joao", "João");
// Two workspace-scoped seats may share an agent id.
const iga = member("beta", "rosa", "Iga", "Gemini");
const dina = member("gama", "dina", "Dina");
const outside = member("other-account", "private", "Private");
const participants = [rosa, joao, iga, dina, outside];
const report = (status: CentralCouncil["status"], members = [rosa, iga]): CentralCouncil => ({
  id: status,
  status,
  createdAt: at(1),
  question: "Como organizar a entrega?",
  members: members.map((m) => ({ ...m, answer: null, revision: null })),
  conclusion: null,
  agreement: null,
  disagreement: null,
});

describe("the council on the phone and tablet", () => {
  const question = editQuestion(blankCouncil, "  Qual opção?  ");
  const single = toggleMember(question, joao);
  const local = toggleMember(single, rosa);
  const across = toggleMember(local, iga);

  test("two or three distinct agents, in tap order, sending the selected ids and AI", () => {
    expect(councilInput(single, false)).toBeNull();
    expect(councilInput({ ...local, shareOpinions: true }, false)).toEqual({
      question: "Qual opção?",
      members: [
        { orgId: "acme", agentId: "joao", model: joao.model },
        { orgId: "acme", agentId: "rosa", model: rosa.model },
      ],
      shareOpinions: false,
    });
    expect(councilInput({ ...local, members: [rosa, rosa] }, false)).toBeNull();
    expect(toggleMember(across, dina)).toBe(across);
    expect(toggleMember(across, joao).members).toEqual([rosa, iga]);
    expect(councilInput({ ...across, members: [rosa, joao, iga, dina], shareOpinions: true }, false)).toBeNull();
  });

  test("the question is trimmed, not silently truncated, and one in progress blocks starting another", () => {
    expect(councilInput(editQuestion(local, "   "), false)).toBeNull();
    const text = "é".repeat(QUESTION_LIMIT);
    expect(councilInput(editQuestion(local, ` ${text} `), false)?.question).toBe(text);
    expect(councilInput(editQuestion(local, `${text}!`), false)).toBeNull();
    expect(councilInput(local, true)).toBeNull();
    for (const status of ["queued", "running", "done", "partial", "failed", "cancelled"] as const) {
      expect(activeCouncil(report(status))).toBe(status === "queued" || status === "running");
    }
  });

  test("sharing is opt-in, bound to the exact question, recipients and models, even across a refresh", () => {
    expect(crossesWorkspaces(across.members)).toBe(true);
    expect(councilInput(across, false)).toBeNull();
    const allowed = { ...across, shareOpinions: true };
    expect(councilInput(allowed, false)?.shareOpinions).toBe(true);
    expect(editQuestion(allowed, "Outra?").shareOpinions).toBe(false);
    expect(toggleMember(allowed, rosa).shareOpinions).toBe(false);
    expect(toggleMember(allowed, iga).shareOpinions).toBe(false);
    expect(currentDraft(allowed, [iga, joao, rosa])).toBe(allowed);
    for (const changed of [[], [{ ...rosa, model: "Another" }], [{ ...rosa, orgId: "beta" }]]) {
      const updated = currentDraft(allowed, [...changed, iga, joao]);
      expect(updated.members).toEqual([joao, iga]);
      expect(updated.shareOpinions).toBe(false);
      expect(councilInput(updated, false)).toBeNull();
    }
  });

  test("search by agent, workspace or model leaves chosen participants out of the results and in the draft", () => {
    const { names, candidates } = councilView({ candidates: participants, councils: [] }, [
      { orgId: "acme", standing: "active", name: "Acme" },
      { orgId: "beta", standing: "active", name: "Beta Comunicação ".repeat(20) },
      { orgId: "gama", standing: "hold", name: "Gama" },
    ]);
    expect(candidates).toEqual([rosa, joao, iga]);
    expect(councilOptions(candidates, [rosa], names, "joao")).toEqual([joao]);
    expect(councilOptions(candidates, [rosa], names, "comunicacao")).toEqual([iga]);
    expect(councilOptions(candidates, [rosa], names, "gemini")).toEqual([iga]);
    expect(councilOptions(candidates, [rosa], names, "rosa")).toEqual([]);
  });

  test("keep a partial report intact and hide even its conclusion on losing a participant's workspace", () => {
    const partial = { ...report("partial"), conclusion: "<img src=x onerror=alert(1)>" };
    partial.members[0].answer = "A".repeat(2000);
    partial.members[0].revision = "B".repeat(2000);
    const running = report("running");
    const board = { candidates: participants, councils: [partial, running, report("done", [rosa, outside])] };
    const acme = { orgId: "acme", standing: "active" as const, name: "Acme" };
    const view = councilView(board, [acme, { orgId: "beta", standing: "active", name: "Beta" }]);
    expect(view.reports).toEqual([partial, running]);
    expect(view.active).toBe(running);
    expect(councilView(board, [acme]).reports).toEqual([]);
    expect(councilView(undefined, []).candidates).toEqual([]);
  });
});

describe("My day", () => {
  test("local midnights, crossing a date boundary, and a task's own workspace", () => {
    const day = new Date(2026, 2, 8, 15, 30);
    const { from, to } = viewRange("day", day);
    expect(from.toISOString()).toBe(new Date(2026, 2, 8).toISOString());
    expect(to.toISOString()).toBe(new Date(2026, 2, 9).toISOString());
    expect(viewRange("day", addDays(day, 1)).from.toISOString()).toBe(to.toISOString());
    expect(clockAt("pt-BR", to.toISOString(), day)).toContain("9 mar");
    expect(workspaceHref("beta", "/issues/2")).toBe("/link?org=beta&to=%2Fissues%2F2");
    const tasks = Array.from({ length: 600 }, (_, i) => ({
      orgId: "beta",
      id: String(i),
      number: i,
      title: "Longa ".repeat(80),
      dueDate: i % 2 ? toYmd(day) : null,
      status: "todo" as const,
      priority: "low" as const,
      canComplete: i > 0,
    }));
    const view = centralDayView({ tasks, events: [], unavailable: [] }, new Map([["beta", "Beta"]]), "", day, day);
    expect(view.tasks.today).toHaveLength(300);
    expect(view.tasks.noDate).toHaveLength(300);
    expect(view.tasks.noDate[0].canComplete).toBe(false);
  });

  test("the tools have room for two columns on tablets except beside an open chat", () => {
    expect(centralLayout(320, 640, 3).hero).toBe("stacked");
    expect(centralLayout(768, 1024, 3).hero).toBe("split");
    expect(centralLayout(1194, 834, 3, true).hero).toBe("stacked");
  });

  test("native labels resolve through the shared translations in both languages", async () => {
    for (const lang of ["pt-BR", "en"] as const) {
      const t = await translator(lang);
      expect(t("centralTools.day")).toBe(lang === "pt-BR" ? "Meu dia" : "My day");
      expect(t("centralTools.council")).toBe(lang === "pt-BR" ? "Conselho" : "Council");
      expect(t("centralTools.complete", { title: "Brief" })).toContain("Brief");
      for (const key of [
        "centralTools.overview",
        "centralTools.status.partial",
        "centralTools.share",
        "aiCockpit.assignment.noMatches",
        "issues.priorityLower.low",
      ] as const) {
        expect(t(key)).not.toBe(key);
      }
    }
  });
});
