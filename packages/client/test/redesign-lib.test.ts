import { describe, expect, test } from "bun:test";
import { inCurrentSession, lateRepliesIn, phoneCallOf, sessionOfRun } from "../src/conversation/types";
import { actionCardOf } from "../src/lib/action-cards";
import {
  DEFAULT_HOME_WIDGETS,
  homeWidgetsOf,
  moveWidget,
  toggleWidget,
  widgetChoices,
  widgetPages,
} from "../src/lib/home-widgets";
import { PLACES, placeOfPath, TOOL_TILES, toolTilesHere } from "../src/lib/places";
import { groupsAreClients } from "../src/lib/portal";

/** The redesign's pure rules (docs/adr/doug-0055-redesign-vidro.md, docs/adr/doug-0056-conversation-sessions.md). */

describe("the five places", () => {
  test("in order, and the page each place holds", () => {
    expect(PLACES).toEqual(["conversations", "portal", "decisions", "review", "tools"]);
    expect(placeOfPath("/org/o1")).toBe("conversations");
    expect(placeOfPath("/org/o1/dm/agent/a1")).toBe("conversations");
    expect(placeOfPath("/org/o1/c/c1")).toBe("conversations");
    expect(placeOfPath("/org/o1/approvals")).toBe("decisions");
    expect(placeOfPath("/org/o1/review/r1")).toBe("review");
    expect(placeOfPath("/org/o1/issues/12")).toBe("tools");
    expect(placeOfPath("/org/o1/widgets")).toBe("tools");
    expect(placeOfPath("/org/o1/widgets/w1")).toBe("tools");
    expect(placeOfPath("/org/o1/settings/general")).toBeNull();
  });

  test("every old sidebar tool is a tile; the ones a workspace lacks or hid leave", () => {
    expect(TOOL_TILES).toContain("routines");
    expect(TOOL_TILES).toContain("taskManager");
    // Painéis left every menu (ADR 0135, addendum of 20 December 2026); its address still belongs to Ferramentas.
    expect(TOOL_TILES as readonly string[]).not.toContain("dashboards");
    expect(placeOfPath("/org/o/dashboards")).toBe("tools");
    const tiles = toolTilesHere(["wiki"], { media: false, whatsapp: true });
    expect(tiles).not.toContain("wiki");
    expect(tiles).not.toContain("media");
    expect(tiles).not.toContain("localApps");
    expect(tiles).not.toContain("widgets");
    expect(tiles).toContain("whatsapp");

    expect(toolTilesHere([], { media: false, whatsapp: false, localApps: true })).toContain("localApps");
    expect(toolTilesHere(["localApps"], { media: false, whatsapp: false, localApps: true })).not.toContain("localApps");
    expect(toolTilesHere([], { media: false, whatsapp: false, homeWidgets: true })).toContain("widgets");
    expect(toolTilesHere(["widgets"], { media: false, whatsapp: false, homeWidgets: true })).not.toContain("widgets");
  });
});

describe("the home's widgets", () => {
  test("the defaults until the person chooses; an empty list is a choice", () => {
    expect(homeWidgetsOf(undefined)).toEqual([...DEFAULT_HOME_WIDGETS]);
    expect(homeWidgetsOf({ homeWidgets: [] })).toEqual([]);
    expect(homeWidgetsOf({ homeWidgets: ["review", "nope", "review"] })).toEqual(["review"]);
  });

  test("where the workspace has no portal: other defaults, and no widget of the portal even when chosen", () => {
    expect(homeWidgetsOf(undefined, false)).toEqual(["decisions", "working", "agenda", "tasks"]);
    expect(homeWidgetsOf({ homeWidgets: ["changes", "review", "portal", "deliveries"] }, false)).toEqual([
      "review",
      "deliveries",
    ]);
    expect(widgetChoices(false)).not.toContain("changes");
    expect(widgetChoices(false)).not.toContain("portal");
    // "Entregas da semana" reads the Drive, not the portal: offered everywhere.
    expect(widgetChoices(false)).toContain("deliveries");
    expect(widgetChoices(true)).toContain("changes");
  });

  test("two to a page; put in, taken out and moved", () => {
    expect(widgetPages(["decisions", "changes", "working"])).toEqual([["decisions", "changes"], ["working"]]);
    expect(toggleWidget(["decisions"], "review")).toEqual(["decisions", "review"]);
    expect(toggleWidget(["decisions", "review"], "decisions")).toEqual(["review"]);
    expect(moveWidget(["decisions", "changes", "working"], "working", 0)).toEqual(["working", "decisions", "changes"]);
  });
});

describe("a conversation's current session on screen", () => {
  const current = {
    id: "s2",
    startedAt: "2026-11-21T10:00:00.000Z",
    endedAt: null,
    current: true,
    title: null,
    messages: 0,
    spans: [{ from: "2026-11-20T09:00:00.000Z", until: "2026-11-20T10:00:00.000Z" }],
    heldRunIds: ["run-old"],
    continuesId: "s1",
  };
  test("its own stretch and the one it carries; never a held run's reply", () => {
    expect(inCurrentSession({ createdAt: "2026-11-21T10:05:00.000Z" }, current)).toBe(true);
    expect(inCurrentSession({ createdAt: "2026-11-20T09:30:00.000Z" }, current)).toBe(true);
    expect(inCurrentSession({ createdAt: "2026-11-20T11:00:00.000Z" }, current)).toBe(false);
    expect(inCurrentSession({ createdAt: "2026-11-21T10:05:00.000Z", agentRunId: "run-old" }, current)).toBe(false);
    expect(inCurrentSession({ createdAt: "2020-01-01T00:00:00.000Z" }, null)).toBe(true);
  });
});

describe("a call's card", () => {
  test("read from the message's meta", () => {
    const meta = { phoneCall: { id: "c1", target: "me", to: "+5511999990101", name: "Ana" } };
    const call = { id: "c1", target: "me", to: "+5511999990101", name: "Ana" } as const;
    expect(phoneCallOf(meta)).toEqual(call);
    expect(actionCardOf(meta)).toEqual({ kind: "phone_call", call });
    expect(phoneCallOf({})).toBeNull();
  });
});

describe("a name as the screens show it", () => {
  test("a name in capitals reads as a name; acronyms, handles and mixed case stay", async () => {
    const { shownName } = await import("../src/lib/shown-name");
    expect(shownName("ROSA")).toBe("Rosa");
    expect(shownName("JOÃO SEO")).toBe("João Seo");
    expect(shownName("MAX")).toBe("Max");
    expect(shownName("IA")).toBe("IA");
    expect(shownName("Ada")).toBe("Ada");
    expect(shownName("Pesquisador Growth")).toBe("Pesquisador Growth");
  });

  test("a role's short form for a message's author line: its first part, whole words", async () => {
    const { shortRole } = await import("../src/lib/shown-name");
    expect(shortRole("Design e capas")).toBe("Design");
    expect(shortRole("Vídeo e edição")).toBe("Vídeo");
    expect(shortRole("Financeiro, cobrança")).toBe("Financeiro");
    expect(shortRole("Research and writing")).toBe("Research");
    expect(shortRole("CEO · braço direito")).toBe("CEO");
    expect(shortRole("Social media")).toBe("Social media");
    expect(shortRole("Edição de vídeo")).toBe("Edição de vídeo");
  });

  test("an agent's name in capitals inside a line reads as a name; other words in capitals stay", async () => {
    const { shownNamesIn } = await import("../src/lib/shown-name");
    const names = ["ROSA", "SONY", "Junin", "MAX"];
    expect(shownNamesIn("ROSA revisa as capas do SONY", names)).toBe("Rosa revisa as capas do Sony");
    expect(shownNamesIn("Relatório PDF para o MAX", names)).toBe("Relatório PDF para o Max");
    expect(shownNamesIn("Junin fecha a semana", names)).toBe("Junin fecha a semana");
    expect(shownNamesIn("ROSAS no jardim", names)).toBe("ROSAS no jardim");
  });
});

describe("Clientes or Grupos: the groups' title on the web and the phone", () => {
  const rooms = [{ name: "general" }, { name: "cafe-aurora", displayName: "Café Aurora" }];
  const clients = [{ client: "cafe-aurora", name: "Café Aurora" }];
  test("Clientes only with the portal and a client's room among the groups", () => {
    expect(groupsAreClients(rooms, { team: true, portalOn: true, clients, failed: false })).toBe(true);
    // No portal here, a portal with no client's room, a personal workspace, a failed read: Grupos.
    expect(groupsAreClients(rooms, { team: true, portalOn: false, clients: undefined, failed: false })).toBe(false);
    expect(groupsAreClients([{ name: "general" }], { team: true, portalOn: true, clients, failed: false })).toBe(false);
    expect(groupsAreClients(rooms, { team: false, portalOn: true, clients, failed: false })).toBe(false);
    expect(groupsAreClients(rooms, { team: true, portalOn: true, clients: undefined, failed: true })).toBe(false);
    // While the clients load nothing moves.
    expect(groupsAreClients(rooms, { team: true, portalOn: true, clients: undefined, failed: false })).toBe(true);
  });
});

describe("a late reply of the session before (docs/adr/doug-0056, addendum 2026-11-22)", () => {
  const first = { id: null, startedAt: "2026-11-22T09:00:00Z", heldRunIds: [] as string[] };
  const current = {
    id: "s2",
    startedAt: "2026-11-22T10:00:00Z",
    endedAt: null,
    current: true,
    title: null,
    messages: 0,
    spans: [],
    heldRunIds: ["run-old"],
    continuesId: null,
  };
  const msg = (id: string, createdAt: string, runId: string | null, threadId: string | null = null) => ({
    id,
    createdAt,
    threadId,
    agentRunId: runId,
    author: runId ? { type: "agent" as const, id: "ag-junin" } : { type: "person" as const, id: "u-ana" },
  });
  test("one line per held run that answered after the pencil, at its first reply; nothing for the current session's", () => {
    const late = lateRepliesIn(
      [
        msg("m0", "2026-11-22T09:59:00Z", "run-old"),
        msg("m1", "2026-11-22T10:00:05Z", null),
        msg("m2", "2026-11-22T10:00:20Z", "run-old"),
        msg("m3", "2026-11-22T10:00:30Z", "run-old"),
        msg("m4", "2026-11-22T10:00:40Z", "run-new"),
        msg("m5", "2026-11-22T10:00:50Z", "run-old", "t1"),
      ],
      current,
    );
    expect(late).toEqual([
      { runId: "run-old", agentId: "ag-junin", messageId: "m2", createdAt: "2026-11-22T10:00:20Z" },
    ]);
    expect(lateRepliesIn([msg("m2", "2026-11-22T10:00:20Z", "run-old")], null)).toEqual([]);
  });
  test("the session a held run belongs to: the one before the first that holds it", () => {
    expect(sessionOfRun([current, first], "run-old")?.id).toBeNull();
    const third = { id: "s3", startedAt: "2026-11-22T11:00:00Z", heldRunIds: ["run-old"] };
    expect(sessionOfRun([third, current, first], "run-old")?.id).toBeNull();
    expect(sessionOfRun([third, current, first], "run-x")).toBeNull();
  });
});
