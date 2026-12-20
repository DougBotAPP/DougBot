import type { ApiClient, CookingBoard, CookingPolicy } from "@dougbot/client";
import { seedCooking } from "./cooking";

export async function seedCookingPage(api: ApiClient, orgId: string, agentId: string, channelId: string) {
  const seed = await seedCooking(api, orgId, agentId, channelId);
  const eligible = api.missions.eligibleAgents;
  api.missions.eligibleAgents = async (org) =>
    (await eligible(org)).map((a) => ({ ...a, projectFolders: ["portal do cliente", "central de atendimento"] }));
  const get = api.missions.get;
  api.missions.get = async (org, id) => ({
    ...(await get(org, id)),
    repoDir: "portal do cliente",
    executor: "agent",
    commandApproval: "always",
  });
  api.agentGroups.list = async () => [{ id: "dev", name: "Desenvolvimento", agentIds: [agentId] }];
  const original = api.missions.cookingQueue,
    mutate = api.missions.changeCookingQueue;
  let policy: CookingPolicy = {
    projectId: seed.portal.id,
    agentIds: [agentId],
    groupIds: [],
    memberIds: [agentId],
    concurrency: 2,
    order: "manual",
  };
  let reversed = false;
  let maxProjects = 2;
  const auto = new Set<string>();
  const crews = new Map<string, import("@dougbot/client").CookingSpecialty[]>();
  const bindings = new Map<string, string>();
  const bind = api.missions.bindCookingFolder;
  api.missions.bindCookingFolder = async (org, input) => {
    const result = await bind(org, input);
    bindings.set(result.projectId, result.folderId);
    return result;
  };
  api.missions.cookingQueue = async (org) => {
    const data = await original(org);
    return {
      ...data,
      crewEnabled: true,
      folders: [
        { id: "portal do cliente", name: "sites/portal" },
        { id: "central de atendimento", name: "apps/suporte" },
      ],
      bindings: Array.from(bindings, ([projectId, folderId]) => ({ projectId, folderId })),
      agentLimits: [{ agentId, maxProjects, activeProjects: 0 }],
      policies: [policy],
      items: (reversed ? [...data.items].reverse() : data.items).map((item) => ({
        ...item,
        autoCrew: auto.has(item.missionId),
        crew: crews.get(item.missionId),
      })),
      executions: data.executions.map((item) => ({
        ...item,
        autoCrew: auto.has(item.missionId),
        crew: crews.get(item.missionId),
      })),
    };
  };
  api.missions.changeCookingQueue = async (org, change) => {
    if (change.action === "configure") policy = { ...change, memberIds: [agentId] };
    else if (change.action === "agentLimit") maxProjects = change.maxProjects;
    else if (change.action === "move") reversed = !reversed;
    else {
      await mutate(org, change);
      if (change.action === "add" && change.autoCrew) auto.add(change.missionId);
      if (change.action === "add" && change.crew) crews.set(change.missionId, change.crew);
    }
    return api.missions.cookingQueue(org);
  };
  let board: CookingBoard = {
    projectId: seed.portal.id,
    revision: 0,
    cards: [
      {
        id: crypto.randomUUID(),
        stage: "ideas",
        kind: "feature",
        title: "Busca por referência",
        notes: "Permitir localizar pedidos pelo código do produto.",
      },
      {
        id: crypto.randomUUID(),
        stage: "planned",
        kind: "bug",
        title: "Data incorreta ao voltar",
        notes: "Verificar o último dia do mês.",
      },
      {
        id: crypto.randomUUID(),
        stage: "doing",
        kind: "milestone",
        title: "Pedidos no celular",
        notes: "Conferir a navegação com teclado aberto.",
      },
      {
        id: crypto.randomUUID(),
        stage: "done",
        kind: "note",
        title: "Mapear filtros atuais",
        notes: "Datas e status disponíveis.",
      },
    ],
  };
  api.missions.cookingBoard = async (_, id) =>
    id === board.projectId ? board : { projectId: id, revision: 0, cards: [] };
  api.missions.saveCookingBoard = async (_, body) => {
    if (body.revision !== board.revision) throw new Error("Out of date");
    board = { ...body, revision: body.revision + 1 };
    return board;
  };
  api.missions.cookingIntern = async () => ({
    name: "Pixel Ninja",
    answer: "Confira o foco ao retornar da segunda tela.",
    dismissed: true,
  });
  return seed;
}
