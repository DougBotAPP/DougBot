/**
 * @dougbot/client: what the web app and the phone app share (ADR 0035):
 * the API types and client, query keys, React Query options and hooks, and
 * realtime. DOM-free: platform effects come in as options. The helpers live
 * under `@dougbot/client/lib/<name>`.
 */
import type { ApiClient } from "./api/client";
import type { FetchLike } from "./api/http";
import { createHttpApi } from "./api/http-client";

export * from "./api/agenda-day";
export * from "./api/agenda-queries";
export * from "./api/boot-queries";
export * from "./api/card-mail-query";
export * from "./api/client";
export * from "./api/context";
export * from "./api/feature-queries";
export * from "./api/http";
export * from "./api/http-client";
export * from "./api/keys";
export * from "./api/missions";
export * from "./api/outbox";
export * from "./api/portal-queries";
export * from "./api/queries";
export * from "./api/snapshot";
export * from "./api/types";
export * from "./api/work-queries";
export * from "./browser";
export * from "./calibration";
export * from "./cli-mcps";
export * from "./conversation/hooks";
export * from "./conversation/types";
export * from "./crm";
export * from "./dashboards";
export * from "./desktop";
export * from "./dev/queries";
export * from "./dev/types";
export * from "./doug-central/council";
export * from "./doug-central/day";
export * from "./doug-central/queries";
export * from "./kanban";
export * from "./lib/bot-state";
export * from "./lib/client-custom";
export * from "./lib/doug-central";
export * from "./lib/doug-central-day";
export * from "./lib/doug-council";
export * from "./lib/doug-team";
export * from "./lib/generation-look";
export * from "./lib/proactivity";
export * from "./lib/slash-commands";
export * from "./live/light";
export * from "./local-apps";
export * from "./marketplace";
export * from "./media/brand";
export * from "./media/inputs";
export * from "./media/queries";
export * from "./media/types";
export * from "./realtime/channel-cache";
export * from "./realtime/connection";
export * from "./realtime/consults";
export * from "./realtime/machines";
export * from "./realtime/receipts";
export * from "./realtime/steer";
export * from "./realtime/streams";
export * from "./realtime/typing";
export * from "./realtime/user-events";
export * from "./scroll-tests";
export * from "./send-checks";
export * from "./vault/hooks";
export * from "./vault/types";
export * from "./video-reviews/hooks";
export * from "./video-reviews/tabs";
export * from "./video-reviews/types";
export * from "./video-reviews/words";
export * from "./wallet/logic";
export * from "./wallet/queries";
export * from "./wallet/types";
export * from "./whatsapp/events";
export * from "./whatsapp/hooks";
export {
  applyLocalChatPreviews,
  dismissLocalWhatsAppSend,
  enqueueWhatsAppChatSend,
  invalidateWhatsAppChatSend,
  isLocalWhatsAppMessage,
  isWhatsAppChatsListQueryKey,
  markWhatsAppFetchStart,
  mergeWhatsAppMessagesData,
  reconcileWhatsAppPage0,
  retryLocalWhatsAppSend,
  whatsappMessageKey,
} from "./whatsapp/send-store";
export * from "./whatsapp/types";

/** The client the web app uses: the real backend on the same origin (`/api/health`, `/api/app/*`). */
export function createApiClient(options: { fetch?: FetchLike; dmSurface?: "chrome" } = {}): ApiClient {
  return createHttpApi({ fetch: options.fetch, ...(options.dmSurface ? { dmSurface: options.dmSurface } : {}) });
}
