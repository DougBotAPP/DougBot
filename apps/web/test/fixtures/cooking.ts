import type { ApiClient } from "@dougbot/client";

/** Two queues and an unassigned proposal for the mission dialog. */
export async function seedCooking(api: ApiClient, orgId: string, agentId: string, channelId: string) {
  const portal = await api.issues.createProject(orgId, { name: "Portal do cliente", color: "teal" });
  const desk = await api.issues.createProject(orgId, { name: "Central de atendimento", color: "indigo" });
  const propose = (goal: string) => api.missions.create(orgId, { agentId, channelId, goal });
  const enqueue = async (goal: string, projectId: string) => {
    const mission = await propose(goal);
    await api.missions.changeCookingQueue(orgId, { action: "add", missionId: mission.id, projectId });
    return mission;
  };
  const first = await enqueue("Corrigir o filtro de pedidos", portal.id);
  await enqueue("Revisar os alertas de chamados", desk.id);
  await enqueue("Validar o cadastro pelo celular", portal.id);
  const candidate = await propose("Melhorar a busca de clientes");
  const get = api.missions.get;
  api.missions.get = async (org, id) => {
    const m = await get(org, id);
    if (id === first.id) {
      m.repoDir = "portal";
      m.plan = {
        ...m.plan,
        version: 1,
        total: 2,
        items: [
          { id: "1", title: "Reproduzir o erro na troca de mês", status: "todo" },
          { id: "2", title: "Corrigir o filtro e testar a navegação", status: "todo" },
        ],
      };
    }
    return m;
  };
  return { portal, desk, first, candidate };
}
