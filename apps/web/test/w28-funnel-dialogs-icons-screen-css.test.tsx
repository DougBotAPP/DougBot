import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type {
  Agent,
  AiAccounts,
  ApiClient,
  Channel,
  KanbanBoard,
  KanbanFieldDef,
  KanbanFieldInput,
  MissionTeammate,
  OrgRole,
  WhatsAppFunnelPage,
} from "@dougbot/client";
import type { ComputerBatch } from "@dougbot/client/lib/computer";
import { Button } from "@dougbot/ui";
import type RFB from "@novnc/novnc";
import type { RfbChannel } from "@novnc/novnc";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { useState } from "react";
import { AccountAssignmentDialog } from "@/components/ai/AccountAssignmentDialog";
import { BulkComputer } from "@/components/computer/BulkComputer";
import { DevTeam } from "@/components/dev/DevTeam";
import { givesText } from "@/components/invite/InviteRows";
import { KanbanFieldsDialog } from "@/components/kanban/KanbanFieldsDialog";
import { type PortalWho, usePortalPeople } from "@/components/portal/members";
import { WorkspaceUsageCapsCard } from "@/components/UsageCapsCard";
import { WelcomeCard } from "@/components/WelcomeCard";
import { WhatsAppFunnelStagesDialog } from "@/components/whatsapp/WhatsAppFunnelStages";
import { createI18n } from "@/i18n";
import { agentDesktopPictures, agentFavicon, agentIconPicture } from "@/lib/agent-app-icon";
import { type ScreenEvent, ScreenSession } from "@/screen/session";
import { createFakeApi, ORG_ID, seedLegacyState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const click = async (el: Element) => {
  await act(async () => void fireEvent.click(el));
  await settle(4);
};

const change = async (el: Element, value: string) => {
  await act(async () => void fireEvent.change(el, { target: { value } }));
  await settle(2);
};

const press = async (el: HTMLElement, key: string) => {
  el.focus();
  await act(async () => void fireEvent.keyDown(el, { key }));
  await settle(5);
};

describe("WhatsAppFunnelStagesDialog lazy board fetch and O(S) stage validation", () => {
  const makePage = (): WhatsAppFunnelPage => ({
    funnel: {
      version: "v1",
      stages: [
        { id: "s1", name: "Entrada", kind: "open" },
        { id: "s2", name: "Qualificação", kind: "open" },
        { id: "s3", name: "Proposta", kind: "open" },
        { id: "s4", name: "Fechamento", kind: "open" },
        { id: "won", name: "Venda ganha", kind: "won" },
        { id: "lost", name: "Venda perdida", kind: "lost" },
      ],
      entry: "s1",
      replied: "s2",
    },
    leads: [],
    totals: [
      { stage: "s1", count: 3, saved: 2, cents: 1000 },
      { stage: "s2", count: 1, saved: 0, cents: 0 },
      { stage: "s3", count: 4, saved: 3, cents: 5000 },
      { stage: "s4", count: 0, saved: 0, cents: 0 },
      { stage: "won", count: 0, saved: 0, cents: 0 },
      { stage: "lost", count: 0, saved: 0, cents: 0 },
    ],
    due: 0,
    matched: 0,
    next: null,
  });

  test("does not call api.kanban.list until board import opens, and validates duplicates and removed-stage moves in O(S)", async () => {
    const state = seedLegacyState();
    const baseApi = createFakeApi(state);
    let kanbanListCalls = 0;
    let savedPayload: unknown = null;

    const api = {
      ...baseApi,
      kanban: {
        ...baseApi.kanban,
        list: async () => {
          kanbanListCalls++;
          return {
            boards: [
              {
                id: "board-1",
                orgId: ORG_ID,
                name: "Comercial CRM",
                description: null,
                kind: "custom" as const,
                listCount: 3,
                cardCount: 0,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            ],
          };
        },
        get: async () => ({
          board: { id: "board-1", name: "Comercial CRM" },
          lists: [
            { id: "lane-a", name: "Novo lead", stageKind: null },
            { id: "lane-b", name: "Em negociação", stageKind: null },
            { id: "lane-w", name: "Fechado ganho", stageKind: "won" },
            { id: "lane-l", name: "Descartado", stageKind: "lost" },
          ],
          cards: [],
        }),
      },
      whatsapp: {
        ...baseApi.whatsapp,
        funnel: async () => makePage(),
        saveFunnelStages: async (_org: string, _acc: string, payload: unknown) => {
          savedPayload = payload;
          return makePage().funnel;
        },
      },
    } as unknown as ApiClient;

    await renderPage(
      <WhatsAppFunnelStagesDialog orgId={ORG_ID} accountId="acc-1" label="Vendas" onClose={() => {}} />,
      { api, org: true },
    );
    await settle(6);

    const dialog = within(screen().getByRole("dialog", { name: "Editar etapas" }));
    // Board list must NOT be fetched while only editing stages.
    expect(kanbanListCalls).toBe(0);

    // Duplicate name detection (trimmed + case-insensitive) and empty name detection
    const stage1 = dialog.getByRole("textbox", { name: "Etapa 1" });
    const stage2 = dialog.getByRole("textbox", { name: "Etapa 2" });
    const saveBtn = dialog.getByRole("button", { name: "Salvar etapas" }) as HTMLButtonElement;

    await change(stage2, "  entrada  ");
    expect(dialog.getAllByText("Já existe uma etapa com este nome.").length).toBe(2);
    expect(saveBtn.disabled).toBe(true);

    await change(stage2, "   ");
    expect(dialog.getByText("Dê um nome à etapa.")).toBeTruthy();
    expect(saveBtn.disabled).toBe(true);

    await change(stage2, "Qualificação");
    expect(saveBtn.disabled).toBe(false);

    // Removing the first stage (s1, saved=2) places its move prompt at the top (after=undefined),
    // and removing s3 (saved=3) places its move prompt under s2 (after="s2").
    await click(dialog.getByRole("button", { name: "Remover Entrada" }));
    await click(dialog.getByRole("button", { name: "Remover Proposta" }));
    expect(saveBtn.disabled).toBe(true);

    const labels = dialog.getAllByText(/^(Etapa \d|Mover \d+ contatos)/).map((el) => el.textContent);
    expect(labels[0]).toBe("Mover 2 contatos de “Entrada” para");
    expect(labels.indexOf("Mover 3 contatos de “Proposta” para")).toBeGreaterThan(labels.indexOf("Etapa 1"));
    expect(labels.indexOf("Mover 3 contatos de “Proposta” para")).toBeLessThan(labels.indexOf("Etapa 2"));

    // Still zero Kanban board requests during stage editing
    expect(kanbanListCalls).toBe(0);

    // Choose destinations and save
    const moveS1 = dialog.getByRole("combobox", { name: "Mover 2 contatos de “Entrada” para" });
    await press(moveS1, "Enter");
    await click(screen().getByRole("option", { name: "Qualificação" }));

    const moveS3 = dialog.getByRole("combobox", { name: "Mover 3 contatos de “Proposta” para" });
    await press(moveS3, "Enter");
    await click(screen().getByRole("option", { name: "Fechamento" }));

    expect(saveBtn.disabled).toBe(false);
    await click(saveBtn);
    expect(savedPayload).toMatchObject({
      entry: "s2",
      replied: "s2",
      moves: { s1: "s2", s3: "s4" },
      boardId: null,
    });
    expect(kanbanListCalls).toBe(0);

    // Opening the board import combobox triggers a single lazy fetch and copies lanes cleanly
    const boardCombo = dialog.getByRole("combobox", { name: "Copiar etapas de um quadro" });
    await press(boardCombo, "Enter");
    expect(kanbanListCalls).toBe(1);
    await click(screen().getByRole("option", { name: "Comercial CRM" }));
    expect((dialog.getByRole("textbox", { name: "Etapa 1" }) as HTMLInputElement).value).toBe("Novo lead");
    expect((dialog.getByRole("textbox", { name: "Etapa 2" }) as HTMLInputElement).value).toBe("Em negociação");
    expect((dialog.getByRole("textbox", { name: "Etapa de venda ganha" }) as HTMLInputElement).value).toBe(
      "Fechado ganho",
    );
    expect((dialog.getByRole("textbox", { name: "Etapa de venda perdida" }) as HTMLInputElement).value).toBe(
      "Descartado",
    );
    expect(stage1).toBeTruthy();
  });
});

describe("InviteRows givesText linear indexing parity", () => {
  test("matches reference sorting, #general placement, deduplication, and fallback across shared look arrays", () => {
    const t = createI18n("pt-BR").t;

    const roles: OrgRole[] = [
      {
        id: "r-everyone",
        name: "Todos",
        kind: "everyone",
        position: 99,
        color: null,
        icon: null,
        permissions: [],
        mentionable: false,
        hoist: false,
        people: 5,
        builtIn: true,
        canEdit: false,
      } as unknown as OrgRole,
      {
        id: "r-ops",
        name: "Operações",
        kind: "custom",
        position: 2,
        color: null,
        icon: null,
        permissions: [],
        mentionable: true,
        hoist: false,
        people: 2,
        builtIn: false,
        canEdit: true,
      } as unknown as OrgRole,
      {
        id: "r-admin",
        name: "Admin",
        kind: "custom",
        position: 1,
        color: null,
        icon: null,
        permissions: [],
        mentionable: true,
        hoist: false,
        people: 1,
        builtIn: false,
        canEdit: true,
      } as unknown as OrgRole,
    ];
    const channels: Pick<Channel, "id" | "name">[] = [
      { id: "c-gen", name: "general" },
      { id: "c-sup", name: "suporte" },
      { id: "c-dev", name: "engenharia" },
    ];
    const agentMap = new Map([
      ["a-1", "Ada"],
      ["a-2", "Atlas"],
    ]);
    const look = {
      roles,
      channels,
      agentName: (id: string) => agentMap.get(id),
      general: true,
      member: true,
    };

    // Duplicate roleIds deduplicated, sorted by position, #general placed first once, missing ids omitted
    const first = givesText(
      t,
      {
        roleIds: ["r-ops", "r-admin", "r-ops", "r-missing"],
        channelIds: ["c-gen", "c-sup", "c-missing", "c-dev"],
        agentIds: ["a-1", "a-gone", "a-2"],
      },
      look,
    );
    expect(first).toContain("Admin");
    expect(first).toContain("Operações");
    expect(first.indexOf("Admin")).toBeLessThan(first.indexOf("Operações"));
    expect(first.match(/Operações/g)?.length).toBe(1);
    expect(first.match(/#general/g)?.length).toBe(1);
    expect(first).toContain("#suporte");
    expect(first).toContain("#engenharia");
    expect(first).toContain("Ada");
    expect(first).toContain("Atlas");

    // Reusing the exact same channels/roles arrays with different flags (general: false, empty roleIds)
    const second = givesText(
      t,
      { roleIds: [], channelIds: ["c-sup"], agentIds: [] },
      { ...look, general: false, member: true },
    );
    expect(second).toContain("Membro");
    expect(second).not.toContain("#general");
    expect(second).toContain("#suporte");

    // Without roleIds, role section is omitted
    const third = givesText(t, { channelIds: ["c-dev"], agentIds: ["a-1"] }, { ...look, general: false });
    expect(third).not.toContain("Membro");
    expect(third).toContain("#engenharia");
    expect(third).toContain("Ada");
  });
});

describe("linearized dialogs and selectors parity", () => {
  test("AccountAssignmentDialog tracks multi-select state via Set accurately", async () => {
    const state = seedLegacyState();
    const baseApi = createFakeApi(state);
    const baseCockpit = await baseApi.agents.aiCockpit(ORG_ID);
    const submitted: unknown[] = [];

    const account: AiAccounts["accounts"][number] = {
      id: "acc-shared",
      kind: "claude",
      provider: "anthropic",
      label: "Claude Team",
      email: "team@example.com",
      computer: "Mac Studio",
      machineId: "m-1",
      shared: true,
      status: "active",
      mine: true,
      usedBy: [],
      usedByIds: [],
      agents: [],
    } as unknown as AiAccounts["accounts"][number];

    const cockpitAgents = Array.from({ length: 12 }, (_, i) => ({
      ...(baseCockpit.agents[0] ?? {}),
      agentId: `ag-${i + 1}`,
      name: `Assistente ${i + 1}`,
      handle: `assist_${i + 1}`,
      role: "Suporte",
      canEdit: true,
      canUsePlans: true,
      account: null,
      computer: { machineId: "m-1", name: "Mac Studio", online: true, mine: true },
      options: [{ kind: "claude", available: true }],
    }));

    const api = {
      ...baseApi,
      agents: {
        ...baseApi.agents,
        aiCockpit: async () => ({ ...baseCockpit, accounts: [account], agents: cockpitAgents }),
        batchAiCockpit: async (_orgId: string, body: { agentIds?: string[] }) => {
          submitted.push(body);
          return { updatedIds: body.agentIds ?? [], failed: [] };
        },
      },
    } as unknown as ApiClient;

    await renderPage(<AccountAssignmentDialog account={account} justConnected={false} onClose={() => {}} />, {
      api,
      org: true,
    });
    await settle(6);

    const dialog = within(screen().getByRole("dialog"));
    const checkboxes = dialog.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(12);

    await click(checkboxes[0] as HTMLElement);
    await click(checkboxes[5] as HTMLElement);
    await click(checkboxes[11] as HTMLElement);

    expect(checkboxes[0]?.closest("label")?.getAttribute("data-selected")).toBe("true");
    expect(checkboxes[1]?.closest("label")?.getAttribute("data-selected")).toBe("false");
    expect(checkboxes[5]?.closest("label")?.getAttribute("data-selected")).toBe("true");
    expect(checkboxes[11]?.closest("label")?.getAttribute("data-selected")).toBe("true");

    await click(dialog.getByRole("button", { name: /Atribuir a 3/ }));
    expect(submitted[0]).toMatchObject({ agentIds: ["ag-1", "ag-6", "ag-12"] });
  });

  test("KanbanFieldsDialog preserves existing field and option ids/colors via Map indexing", async () => {
    const state = seedLegacyState();
    const baseApi = createFakeApi(state);
    let savedFields: KanbanFieldInput[] | undefined;

    const existingFields: KanbanFieldDef[] = [
      {
        id: "fld-stage",
        name: "Origem",
        type: "select",
        showOnCard: true,
        options: [
          { id: "opt-1", label: "Orgânico", color: "green" },
          { id: "opt-2", label: "Indicação", color: "sky" },
        ],
      },
      {
        id: "fld-tags",
        name: "Etiquetas",
        type: "multi_select",
        showOnCard: false,
        options: [{ id: "opt-vip", label: "VIP", color: "amber" }],
      },
    ];
    const board = {
      id: "board-fields",
      orgId: ORG_ID,
      name: "Pipeline",
      fields: existingFields,
      lists: [],
      cards: [],
    } as unknown as KanbanBoard;

    const api = {
      ...baseApi,
      kanban: {
        ...baseApi.kanban,
        update: async (_orgId: string, _boardId: string, patch: { fields?: KanbanFieldInput[] }) => {
          savedFields = patch.fields;
          return board;
        },
      },
    } as unknown as ApiClient;

    await renderPage(<KanbanFieldsDialog open board={board} onClose={() => {}} />, { api, org: true });
    await settle(4);

    const dialog = within(screen().getByRole("dialog"));
    const optionInputs = dialog.getAllByPlaceholderText("Opções separadas por vírgula");
    // Mix existing options (case-insensitive) and new options
    await change(optionInputs[0] as HTMLElement, "orgânico, Parceiro, INDICAÇÃO");
    await change(optionInputs[1] as HTMLElement, "vip, Urgente");

    await click(dialog.getByRole("button", { name: /^Salvar/ }));
    expect(savedFields).toEqual([
      {
        id: "fld-stage",
        name: "Origem",
        type: "select",
        showOnCard: true,
        options: [
          { id: "opt-1", label: "orgânico", color: "green" },
          { label: "Parceiro" },
          { id: "opt-2", label: "INDICAÇÃO", color: "sky" },
        ],
      },
      {
        id: "fld-tags",
        name: "Etiquetas",
        type: "multi_select",
        showOnCard: false,
        options: [{ id: "opt-vip", label: "vip", color: "amber" }, { label: "Urgente" }],
      },
    ]);
  });

  test("DevTeam pre-indexes teammates and free agents without losing selection or add/remove behavior", async () => {
    const state = seedLegacyState();
    const baseApi = createFakeApi(state);
    const baseAgent = state.agents[0] as Agent;
    const directoryAgents: Agent[] = [
      { ...baseAgent, id: "lead-1", name: "Líder", handle: "lider", role: "Tech Lead", canTalk: true },
      { ...baseAgent, id: "ag-qa", name: "Clara", handle: "clara", role: "QA Tester", canTalk: true },
      { ...baseAgent, id: "ag-rev", name: "Beto", handle: "beto", role: "Code Reviewer", canTalk: true },
      { ...baseAgent, id: "ag-sec", name: "Nina", handle: "nina", role: "Security Engineer", canTalk: true },
    ];
    const api = {
      ...baseApi,
      agents: { ...baseApi.agents, list: async () => directoryAgents },
    } as unknown as ApiClient;

    let latestTeam: MissionTeammate[] = [];
    function Host() {
      const [team, setTeam] = useState<MissionTeammate[]>([]);
      latestTeam = team;
      return (
        <main className="dev-home">
          <DevTeam leadId="lead-1" team={team} onChange={setTeam} />
        </main>
      );
    }

    await renderPage(<Host />, { api, org: true });
    await settle(6);

    // Adding test picks Clara (QA), then adding review picks Beto (Code Reviewer)
    await click(screen().getByRole("button", { name: /test/i }));
    expect(latestTeam).toEqual([{ agentId: "ag-qa", job: "test", delivers: "advice" }]);
    expect(screen().getByRole("button", { name: "Tirar Clara da equipe" })).toBeTruthy();

    await click(screen().getByRole("button", { name: /revis/i }));
    expect(latestTeam).toHaveLength(2);
    expect(latestTeam[1]).toEqual({ agentId: "ag-rev", job: "review", delivers: "advice" });

    // Removing first teammate leaves only Beto
    await click(screen().getByRole("button", { name: "Tirar Clara da equipe" }));
    expect(latestTeam).toHaveLength(1);
    expect(latestTeam[0]?.agentId).toBe("ag-rev");
  });

  test("BulkComputer resolves machine status via batchByMachineId Map and submits selected agents", async () => {
    const state = seedLegacyState();
    const baseApi = createFakeApi(state);
    const makeMachine = (id: string, name: string, online: boolean): ComputerBatch["machine"] =>
      ({
        id,
        name,
        os: "darwin",
        status: online ? "online" : "offline",
        online,
        mode: "user",
        lastSeenAt: new Date().toISOString(),
      }) as unknown as ComputerBatch["machine"];

    const batches: ComputerBatch[] = [
      {
        machine: makeMachine("m-1", "Mac Mini", true),
        eligible: 2,
        agents: [
          { id: "ag-1", name: "Ada" },
          { id: "ag-2", name: "Atlas", from: makeMachine("m-2", "MacBook", false) },
        ],
      },
      {
        machine: makeMachine("m-2", "MacBook", false),
        eligible: 1,
        agents: [{ id: "ag-1", name: "Ada" }],
      },
    ];

    await renderPage(
      <main className="settings__main">
        <BulkComputer batches={batches} emptyLabel="Sem computador" />
      </main>,
      { api: baseApi, org: true },
    );
    await settle(4);

    await click(screen().getByRole("button"));
    const dialog = within(screen().getByRole("dialog"));
    expect(dialog.getByText("Mac Mini")).toBeTruthy();
    expect(dialog.getAllByText("MacBook").length).toBeGreaterThanOrEqual(1);

    // Uncheck second agent and verify only 1 remains checked
    const checks = dialog.getAllByRole("checkbox");
    expect(checks).toHaveLength(3); // select-all + 2 agents
    await click(checks[2] as HTMLElement);
    expect((checks[1] as HTMLInputElement).getAttribute("aria-checked")).toBe("true");
    expect((checks[2] as HTMLInputElement).getAttribute("aria-checked")).toBe("false");
  });

  test("usePortalPeople choices uses lazy Set lookup for restricted agents in `on`", async () => {
    const state = seedLegacyState();
    const baseApi = createFakeApi(state);
    if (state.me?.organizations[0]) state.me.organizations[0].role = "member";
    const baseAgent = state.agents[0] as Agent;
    const agents: Agent[] = [
      { ...baseAgent, id: "ag-open", name: "Público", canTalk: true, canManage: false, canEdit: false },
      { ...baseAgent, id: "ag-priv-1", name: "Privado 1", canTalk: false, canManage: false, canEdit: false },
      { ...baseAgent, id: "ag-priv-2", name: "Privado 2", canTalk: false, canManage: false, canEdit: false },
      { ...baseAgent, id: "ag-priv-3", name: "Privado 3", canTalk: false, canManage: false, canEdit: false },
    ];
    const api = {
      ...baseApi,
      agents: { ...baseApi.agents, list: async () => agents },
    } as unknown as ApiClient;

    let choicesFn: ((on?: readonly string[]) => PortalWho[]) | undefined;
    function Probe() {
      const portal = usePortalPeople();
      choicesFn = portal.choices;
      return null;
    }

    await renderPage(<Probe />, { api, org: true });
    await settle(6);

    const withoutOn = choicesFn?.([]) ?? [];
    expect(withoutOn.filter((w) => w.type === "agent").map((w) => w.id)).toEqual(["ag-open"]);

    const withOn = choicesFn?.(["ag-priv-1", "ag-priv-3", "ag-missing"]) ?? [];
    expect(withOn.filter((w) => w.type === "agent").map((w) => w.id)).toEqual(["ag-open", "ag-priv-1", "ag-priv-3"]);
  });
});

describe("agent-app-icon bounded caching, rejection eviction, and precomputed squircle", () => {
  test("caches agentIconPicture promises, evicts on rejection, bounds cache at 64, and traces exact superellipse", async () => {
    let toDataUrlCalls = 0;
    let shouldFail = false;
    const traced: { cmd: "M" | "L"; x: number; y: number }[] = [];

    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    const origImage = globalThis.Image;

    const fakeCtx = {
      createLinearGradient: () => ({ addColorStop: () => {} }),
      fillStyle: "",
      shadowColor: "",
      shadowBlur: 0,
      shadowOffsetY: 0,
      fillRect: () => {},
      drawImage: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: (x: number, y: number) => traced.push({ cmd: "M", x, y }),
      lineTo: (x: number, y: number) => traced.push({ cmd: "L", x, y }),
      closePath: () => {},
      fill: () => {},
      clip: () => {},
      roundRect: () => {},
    };

    HTMLCanvasElement.prototype.getContext = (() =>
      fakeCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = () => {
      toDataUrlCalls++;
      if (shouldFail) throw new Error("transient canvas error");
      return `data:image/png;base64,CALL${toDataUrlCalls}`;
    };
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    (globalThis as unknown as { Image: typeof Image }).Image = FakeImage as unknown as typeof Image;

    try {
      // 1. Cache hit returns identical Promise and runs canvas render once
      const look = { shape: "squircle" as const, color: "sky" as const, eyes: "round" as const };
      const p1 = agentIconPicture(look, 160, "CacheAgent");
      const p2 = agentIconPicture(look, 160, "CacheAgent");
      expect(p1).toBe(p2);
      const url1 = await p1;
      const url2 = await agentIconPicture(look, 160, "CacheAgent");
      expect(url2).toBe(url1);
      expect(toDataUrlCalls).toBe(1);

      // 2. Rejected promise is evicted so subsequent call retries cleanly
      const failLook = { shape: "torre" as const, color: "rose" as const, eyes: "wide" as const };
      shouldFail = true;
      await expect(agentIconPicture(failLook, 160, "TransientFail")).rejects.toThrow("transient canvas error");
      shouldFail = false;
      const recovered = await agentIconPicture(failLook, 160, "TransientFail");
      expect(recovered).toStartWith("data:image/png;base64,CALL");

      // 3. Bounded cache (MAX = 64): inserting 65 distinct keys evicts the oldest key
      const firstKeyLook = { shape: "petala" as const, color: "amber" as const, eyes: "happy" as const };
      const beforeEvict = toDataUrlCalls;
      await agentIconPicture(firstKeyLook, 160, "Evict-0");
      expect(toDataUrlCalls).toBe(beforeEvict + 1);
      for (let i = 1; i <= 64; i++) {
        await agentIconPicture(firstKeyLook, 160, `Evict-${i}`);
      }
      const afterFill = toDataUrlCalls;
      // Evict-0 was evicted after 64 newer entries, so requesting it again recomputes
      await agentIconPicture(firstKeyLook, 160, "Evict-0");
      expect(toDataUrlCalls).toBe(afterFill + 1);

      // 4. agentFavicon caches data URL and distinguishes look fields
      const fav1 = agentFavicon(look, 32, "FavAgent");
      const fav2 = agentFavicon(look, 32, "FavAgent");
      const favDifferent = agentFavicon({ ...look, color: "violet" }, 32, "FavAgent");
      expect(fav1).toBe(fav2);
      expect(fav1).not.toBe(favDifferent);
      expect(fav1).toStartWith("data:image/svg+xml;charset=utf-8,");

      // 5. Precomputed squircle traces exact 361-point superellipse twice (shadow + clip)
      traced.length = 0;
      const pics = await agentDesktopPictures(look, "DesktopAgent");
      expect(pics.dock).toBeTruthy();
      expect(pics.window).toBeTruthy();
      expect(traced).toHaveLength(361 * 2);
      expect(traced[0]?.cmd).toBe("M");
      expect(traced[1]?.cmd).toBe("L");
      // Verify sample angles against exact formula (px = 512 => u = 0.5, r = 206, c = 256)
      for (const idx of [0, 45, 90, 180, 270, 360]) {
        const t = (idx / 360) * Math.PI * 2;
        const cos = Math.cos(t);
        const sin = Math.sin(t);
        const expectedX = 256 + 206 * Math.sign(cos) * Math.abs(cos) ** (2 / 5);
        const expectedY = 256 + 206 * Math.sign(sin) * Math.abs(sin) ** (2 / 5);
        expect(Math.abs((traced[idx]?.x ?? 0) - expectedX)).toBeLessThan(1e-12);
        expect(Math.abs((traced[idx]?.y ?? 0) - expectedY)).toBeLessThan(1e-12);
      }
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toDataURL = origToDataURL;
      (globalThis as unknown as { Image: typeof Image }).Image = origImage;
    }
  });
});

describe("ScreenSession reused pointer frame and hidden-tab look() guard", () => {
  test("reuses a single 6-byte Uint8Array across pointer() calls and skips canvas readbacks while document.hidden is true", () => {
    const target = document.createElement("div");
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 600;
    target.appendChild(canvas);

    const sentViews: Uint8Array[] = [];
    const sentSnapshots: number[][] = [];
    const events: ScreenEvent[] = [];
    const hooks: { connect: (() => void) | null; look: (() => void) | null } = { connect: null, look: null };
    let cleared = false;
    let readbacks = 0;

    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;

    HTMLCanvasElement.prototype.getContext = (() => ({
      drawImage: () => {},
      getImageData: () => {
        readbacks++;
        // Non-black non-uniform pixels so showsPicture() returns true when visible
        const data = new Uint8ClampedArray(16 * 12 * 4).fill(128);
        data[0] = 255;
        data[1] = 60;
        data[2] = 30;
        data[3] = 255;
        return { data };
      },
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    globalThis.setInterval = ((fn: () => void) => {
      hooks.look = fn;
      return 12345 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = ((id: unknown) => {
      if (id === 12345) cleared = true;
    }) as unknown as typeof clearInterval;

    const fakeSocket = {
      binaryType: "arraybuffer",
      readyState: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
      send: (frame: unknown) => {
        const bytes = frame as Uint8Array;
        sentViews.push(bytes);
        sentSnapshots.push([...bytes]);
      },
      close: () => {},
    };
    const fakeRfb = {
      viewOnly: false,
      qualityLevel: 0,
      compressionLevel: 0,
      scaleViewport: false,
      resizeSession: false,
      focusOnClick: false,
      background: "",
      addEventListener: (type: string, fn: () => void) => {
        if (type === "connect") hooks.connect = fn;
      },
      disconnect: () => {},
    };

    try {
      const session = new ScreenSession(
        target,
        { orgId: "org", agentId: "ada", base: { protocol: "https:", host: "app.example" } },
        {
          createRfb: (_el: HTMLElement, _ch: RfbChannel) => fakeRfb as unknown as RFB,
          createSocket: () => fakeSocket as unknown as WebSocket,
          post: (e) => events.push(e),
        },
      );

      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      session.set({ connect: true, mode: "control" });
      readbacks = 0; // Ignore any open() holdPicture probe; measure look() specifically

      // Trigger connect while hidden: initial look() + 10 polling ticks must do 0 canvas readbacks
      hooks.connect?.();
      for (let i = 0; i < 10; i++) hooks.look?.();
      expect(readbacks).toBe(0);
      expect(events).not.toContainEqual({ type: "view", state: "live" });

      // Pointer frames reuse the exact same 6-byte Uint8Array buffer
      session.pointer(300.4, 200.6, 1);
      session.pointer(-10, 70000, 0x104);
      expect(sentViews).toHaveLength(2);
      expect(sentViews[0]).toBe(sentViews[1]);
      expect(sentViews[0]?.byteLength).toBe(6);
      expect(sentSnapshots[0]).toEqual([5, 1, 300 >> 8, 300 & 0xff, 201 >> 8, 201 & 0xff]);
      expect(sentSnapshots[1]).toEqual([5, 4, 0, 0, 0xff, 0xff]);

      // Once tab becomes visible, the next look() tick reads the canvas, reports size + live, and clears interval
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      hooks.look?.();
      expect(readbacks).toBe(1);
      expect(cleared).toBe(true);
      expect(events).toContainEqual({ type: "size", width: 800, height: 600 });
      expect(events).toContainEqual({ type: "view", state: "live" });

      session.set({ connect: false, mode: "watch" });
    } finally {
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      HTMLCanvasElement.prototype.getContext = origGetContext;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });
});

describe("WelcomeCard and UsageCapsCard data attributes without :has() selectors", () => {
  test("welcome.css and usage-caps.css contain zero :has() selectors and use explicit data attributes", () => {
    const welcomeCss = readFileSync(resolve("apps/web/src/components/welcome.css"), "utf8");
    const usageCapsCss = readFileSync(resolve("apps/web/src/components/usage-caps.css"), "utf8");

    expect(welcomeCss).not.toContain(":has(");
    expect(welcomeCss).toContain(".welcome-card[data-closable] .welcome-card__text");

    expect(usageCapsCss).not.toContain(":has(");
    expect(usageCapsCss).toContain(".usage-caps__actions[data-single] > .ac-btn--primary");
  });

  test("WelcomeCard sets data-closable only when onClose is provided", async () => {
    const state = seedLegacyState();
    const api = createFakeApi(state);
    await renderPage(
      <main className="page">
        <WelcomeCard
          title="Boas-vindas"
          titleId="w-closable"
          lead="Comece por aqui."
          actions={<Button>Começar</Button>}
          onClose={() => {}}
          closeLabel="Fechar"
        />
        <WelcomeCard title="Sem fechar" titleId="w-static" lead="Sem botão fechar." />
      </main>,
      { api, org: true },
    );
    await settle(3);

    const cards = [...document.querySelectorAll<HTMLElement>(".welcome-card")];
    expect(cards).toHaveLength(2);
    expect(cards[0]?.hasAttribute("data-closable")).toBe(true);
    expect(cards[0]?.querySelector(".welcome-card__close")).not.toBeNull();
    expect(cards[1]?.hasAttribute("data-closable")).toBe(false);
    expect(cards[1]?.querySelector(".welcome-card__close")).toBeNull();
  });

  test("UsageCapsCard sets data-single on .usage-caps__actions matching its single action button", async () => {
    const state = seedLegacyState();
    const baseApi = createFakeApi(state);
    const api = {
      ...baseApi,
      orgs: {
        ...baseApi.orgs,
        usageCaps: async () => ({
          canEdit: true,
          money: true,
          stops: "unattended" as const,
          alertPercents: [80],
          workspace: { dailyUsd: 10, monthlyUsd: 100, dailyTokens: null, monthlyTokens: null },
          agents: {},
          states: [],
          totals: {
            today: { usd: 0, tokens: 0 },
            month: { usd: 0, tokens: 0 },
          },
        }),
      },
    } as unknown as ApiClient;

    await renderPage(
      <main className="settings__main">
        <WorkspaceUsageCapsCard />
      </main>,
      { api, org: true },
    );
    await settle(6);

    const actions = document.querySelector<HTMLElement>(".usage-caps__actions");
    expect(actions).not.toBeNull();
    expect(actions?.hasAttribute("data-single")).toBe(true);
    expect(actions?.querySelectorAll(":scope > .ac-btn").length).toBe(1);
  });
});
