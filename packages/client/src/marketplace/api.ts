import { enc, type Requester } from "../api/http";
import type {
  ImportMarketplaceBotInput,
  ImportMarketplaceBotResult,
  ImportMarketplaceSkillInput,
  ImportMarketplaceSkillResult,
  MarketplaceBotPublishPreview,
  MarketplaceCatalogQuery,
  MarketplaceCatalogView,
  MarketplaceListingSummary,
  PublishMarketplaceBotInput,
  PublishMarketplaceSkillInput,
} from "./types";

/** Marketplace of Bots and Skills (docs/adr/doug-0114-marketplace-bots-skills.md). */
export interface MarketplaceApi {
  catalog(orgId: string, query?: MarketplaceCatalogQuery): Promise<MarketplaceCatalogView>;
  importBot(orgId: string, itemId: string, input?: ImportMarketplaceBotInput): Promise<ImportMarketplaceBotResult>;
  importSkill(
    orgId: string,
    itemId: string,
    input?: ImportMarketplaceSkillInput,
  ): Promise<ImportMarketplaceSkillResult>;
  previewBotPublish(orgId: string, agentId: string): Promise<MarketplaceBotPublishPreview>;
  publishBot(orgId: string, input: PublishMarketplaceBotInput): Promise<MarketplaceListingSummary>;
  publishSkill(orgId: string, input: PublishMarketplaceSkillInput): Promise<MarketplaceListingSummary>;
  deleteListing(orgId: string, listingId: string): Promise<void>;
}

const base = (orgId: string) => `/api/app/organizations/${enc(orgId)}/marketplace`;

export function createMarketplaceApi(request: Requester): MarketplaceApi {
  return {
    catalog: (orgId, query) =>
      request<MarketplaceCatalogView>(base(orgId), {
        query: query
          ? {
              kind: query.kind,
              category: query.category,
              q: query.q,
              locale: query.locale,
            }
          : undefined,
      }),
    importBot: (orgId, itemId, input = {}) =>
      request<ImportMarketplaceBotResult>(`${base(orgId)}/bots/${enc(itemId)}/import`, { json: input }),
    importSkill: (orgId, itemId, input = {}) =>
      request<ImportMarketplaceSkillResult>(`${base(orgId)}/skills/${enc(itemId)}/import`, { json: input }),
    previewBotPublish: (orgId, agentId) =>
      request<MarketplaceBotPublishPreview>(`${base(orgId)}/publish-preview/bot/${enc(agentId)}`),
    publishBot: (orgId, input) => request<MarketplaceListingSummary>(`${base(orgId)}/publish/bot`, { json: input }),
    publishSkill: (orgId, input) => request<MarketplaceListingSummary>(`${base(orgId)}/publish/skill`, { json: input }),
    deleteListing: (orgId, listingId) =>
      request<void>(`${base(orgId)}/listings/${enc(listingId)}`, { method: "DELETE" }),
  };
}
