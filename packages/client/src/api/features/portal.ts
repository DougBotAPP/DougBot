import { enc } from "../http";
import type { PortalBrandSettings, PortalClientsList, PortalNoticeNumber } from "../types";
import { type FeatureApiContract, type FeatureApiDeps, makeField, org } from "./shared";

export function createPortalFeatures({ request }: FeatureApiDeps) {
  const field = makeField(request);
  return {
    portal: {
      overview: (orgId) => request(`${org(orgId)}/portal`),
      board: (orgId, client) => request(`${org(orgId)}/portal/clients/${enc(client)}`),
      createCard: (orgId, input) => field("card", `${org(orgId)}/portal/cards`, { json: input }),
      updateCard: (orgId, cardId, input) =>
        field("card", `${org(orgId)}/portal/cards/${enc(cardId)}`, {
          method: "PATCH",
          json: input,
        }),
      moveCardStage: (orgId, cardId, input) =>
        request(`${org(orgId)}/portal/cards/${enc(cardId)}/stage`, { json: input }),
      cardHistory: (orgId, cardId) => request(`${org(orgId)}/portal/cards/${enc(cardId)}/history`),
      deleteCard: (orgId, cardId) => request(`${org(orgId)}/portal/cards/${enc(cardId)}`, { method: "DELETE" }),
      send: (orgId, input) => field("job", `${org(orgId)}/portal/send`, { json: input }),
      job: (orgId, jobId) => field("job", `${org(orgId)}/portal/jobs/${enc(jobId)}`),
      deleteItem: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}`, { method: "DELETE" }),
      archiveItem: (orgId, client, itemId, reason) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/archive`, {
          json: reason ? { reason } : {},
        }),
      restoreItem: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/restore`, { json: {} }),
      archived: (orgId, client) => request(`${org(orgId)}/portal/clients/${enc(client)}/archived`),
      editItem: (orgId, client, itemId, edit) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}`, {
          method: "PATCH",
          json: edit,
        }),
      schedule: (orgId, client, itemId, scheduledFor) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/schedule`, {
          json: { scheduledFor },
        }),
      approveForClient: (orgId, client, itemId, note, channel) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/approve`, {
          json: { ...(note ? { note } : {}), ...(channel ? { channel } : {}) },
        }),
      plan: (orgId, client) => request(`${org(orgId)}/portal/clients/${enc(client)}/plan`),
      mine: (orgId) => request(`${org(orgId)}/portal/mine`),
      pipeline: (orgId) => request(`${org(orgId)}/portal/pipeline`),
      history: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/history`),
      toSchedule: (orgId) => request(`${org(orgId)}/portal/to-schedule`),
      tasks: (orgId) => field("tasks", `${org(orgId)}/portal/tasks`),
      createList: (orgId, client, name, kind, week) =>
        field("list", `${org(orgId)}/portal/clients/${enc(client)}/lists`, {
          json: { name, ...(kind ? { kind } : {}), ...(week ? { week } : {}) },
        }),
      orderLists: (orgId, client, ids) =>
        field("lists", `${org(orgId)}/portal/clients/${enc(client)}/lists/order`, {
          method: "PUT",
          json: { ids },
        }),
      renameList: (orgId, listId, name) =>
        field("list", `${org(orgId)}/portal/lists/${enc(listId)}`, {
          method: "PATCH",
          json: { name },
        }),
      setListWeek: (orgId, listId, week) =>
        field("list", `${org(orgId)}/portal/lists/${enc(listId)}`, {
          method: "PATCH",
          json: { week },
        }),
      setListKind: (orgId, listId, kind) =>
        field("list", `${org(orgId)}/portal/lists/${enc(listId)}`, {
          method: "PATCH",
          json: { kind },
        }),
      deleteList: (orgId, listId) => request(`${org(orgId)}/portal/lists/${enc(listId)}`, { method: "DELETE" }),
      labels: (orgId) => field("labels", `${org(orgId)}/portal/labels`),
      createLabel: (orgId, input) => field("label", `${org(orgId)}/portal/labels`, { json: input }),
      updateLabel: (orgId, labelId, change) =>
        field("label", `${org(orgId)}/portal/labels/${enc(labelId)}`, {
          method: "PATCH",
          json: change,
        }),
      deleteLabel: (orgId, labelId) => request(`${org(orgId)}/portal/labels/${enc(labelId)}`, { method: "DELETE" }),
      setClientColor: (orgId, client, color) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/color`, { method: "PUT", json: { color } }),
      clientSettings: (orgId) => request(`${org(orgId)}/portal/client-settings`),
      setAfterApprove: (orgId, client, afterApprove) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/after-approve`, {
          method: "PUT",
          json: { afterApprove },
        }),
      setClientPortalPolicy: (orgId, client, portalPolicy) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/portal-policy`, {
          method: "PUT",
          json: { portalPolicy },
        }),
      setClientName: (orgId, client, name) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/name`, {
          method: "PUT",
          json: { name },
        }),
      setClientMode: (orgId, client, mode) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/mode`, {
          method: "PUT",
          json: { mode },
        }),
      makeClient: (orgId, input) => request(`${org(orgId)}/portal/clients`, { method: "POST", json: input }),
      setClientHidden: (orgId, client, hidden) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/hidden`, { method: "PUT", json: { hidden } }),
      setClientLogo: async (orgId, client, image) => {
        const path = `${org(orgId)}/portal/clients/${enc(client)}/logo`;
        if (image) await request<{ logo: string }>(path, { method: "PUT", json: image });
        else await request<void>(path, { method: "DELETE" });
      },
      addComment: (orgId, cardId, text) =>
        field("card", `${org(orgId)}/portal/cards/${enc(cardId)}/comments`, {
          json: { text },
        }),
      cardThread: (orgId, cardId) =>
        field("thread", `${org(orgId)}/portal/cards/${enc(cardId)}/thread`, { method: "POST" }),
      deleteComment: (orgId, cardId, commentId) =>
        field("card", `${org(orgId)}/portal/cards/${enc(cardId)}/comments/${enc(commentId)}`, {
          method: "DELETE",
        }),
      clients: async (orgId) => request<PortalClientsList>(`${org(orgId)}/portal-clients`),
      saveClient: (orgId, client, input) =>
        field("client", `${org(orgId)}/portal-clients/${enc(client)}`, {
          method: "PUT",
          json: input,
        }),
      removeClient: async (orgId, client) => {
        await request(`${org(orgId)}/portal-clients/${enc(client)}`, { method: "DELETE" });
      },
      newClientLink: (orgId, client) =>
        field("link", `${org(orgId)}/portal-clients/${enc(client)}/link`, {
          method: "POST",
          json: {},
        }),
      revokeClientLink: async (orgId, client) => {
        await request(`${org(orgId)}/portal-clients/${enc(client)}/link`, { method: "DELETE" });
      },
      brandSettings: (orgId) => request<PortalBrandSettings>(`${org(orgId)}/portal-brand`),
      saveBrand: async (orgId, brand) => {
        await request(`${org(orgId)}/portal-brand`, { method: "PUT", json: brand });
      },
      noticeSettings: async (orgId) =>
        request<{ number: string | null; numbers: PortalNoticeNumber[] }>(`${org(orgId)}/portal-notices`),
      setNoticeNumber: async (orgId, number) => {
        await request(`${org(orgId)}/portal-notices`, { method: "PUT", json: { number } });
      },
      markPublished: async (orgId, client, item, input = {}) => {
        await request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(item)}/published`, {
          method: "POST",
          json: input,
        });
      },
    },
  } satisfies FeatureApiContract;
}
