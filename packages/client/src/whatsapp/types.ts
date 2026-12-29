import type * as AppApi from "@dougbot/ui/app-api";
import type { AgentBrain, AgentBrainLine, BrainKind } from "../api/types";
/** WhatsApp numbers as the apps read them (`apps/server/src/routes/app/whatsapp.ts`). */

export type WhatsAppStatus = AppApi.WhatsAppStatus;
export type WhatsAppProvider = AppApi.WhatsAppProvider;
export type WhatsAppChatFilter = AppApi.WhatsAppChatFilter;
export type WhatsAppAgentMode = AppApi.WhatsAppAgentMode;
export type WhatsAppChatSuggestion = AppApi.WhatsAppChatSuggestion;
export type WhatsAppMediaTab = AppApi.WhatsAppMediaTab;
export type WhatsAppAutoReplyConfig = AppApi.WhatsAppAutoReplyConfig;
export type WhatsAppPixConfig = AppApi.WhatsAppPixConfig;
export type WhatsAppChatChecklistItem = AppApi.WhatsAppChatChecklistItem;
export type WhatsAppChatDossier = AppApi.WhatsAppChatDossier;
export type WhatsAppMessagePix = AppApi.WhatsAppMessagePix;
export type WhatsAppQuickReply = AppApi.WhatsAppQuickReply;
export type WhatsAppAccount = AppApi.WhatsAppAccount;
export type WhatsAppPace = AppApi.WhatsAppPace;
export type WhatsAppAgentStyle = AppApi.WhatsAppAgentStyle;
export type WhatsAppOverview = AppApi.WhatsAppOverview;
export type WhatsAppChat = AppApi.WhatsAppChat<WhatsAppMessageStatus>;
export type WhatsAppChatAgent = AppApi.WhatsAppChatAgent;
export type WhatsAppMessageStatus = "sending" | AppApi.WhatsAppMessageStatus;
export type WhatsAppMessageMention = AppApi.WhatsAppMessageMention;
export type WhatsAppAccountFile = AppApi.WhatsAppAccountFile;
export interface WhatsAppMessage extends AppApi.WhatsAppMessage<WhatsAppMessageStatus> {
  /** Client-only optimistic state for messages sent from this device before server confirmation. */
  local?: "pending" | "failed";
  /** Client-only correlation id kept across local → server handoff for a stable React key. */
  clientId?: string;
}
export type WhatsAppQuote = AppApi.WhatsAppQuote;
export type WhatsAppGroupAutopilotMode = AppApi.WhatsAppGroupAutopilotMode;
export type WhatsAppGroupTriggerMode = AppApi.WhatsAppGroupTriggerMode;
export type WhatsAppGroupSenderPolicy = AppApi.WhatsAppGroupSenderPolicy;
export type WhatsAppGroupConfig = AppApi.WhatsAppGroupConfig;
export type WhatsAppGroupConfigInput = AppApi.WhatsAppGroupConfigInput;
export type WhatsAppGroupInfo = AppApi.WhatsAppGroupInfo;

/** `name` null: one of the first six stages, named in the reader's language. */
export interface WhatsAppFunnelStage {
  id: string;
  name: string | null;
  kind: "open" | "won" | "lost";
}
/** A number's stages (docs/adr/doug-0246-whatsapp-funnel.md): the open ones in order, then the win and the loss. */
export interface WhatsAppFunnelStages {
  version: string | null;
  stages: WhatsAppFunnelStage[];
  entry: string;
  replied: string;
}
export interface WhatsAppFunnelStagesEdit extends WhatsAppFunnelStages {
  /** A removed stage's id to the open stage its contacts go to. */
  moves: Record<string, string>;
  /** The board whose lists these stages are: its linked conversations go to their card's stage. */
  boardId?: string | null;
}
export interface WhatsAppDealEdit {
  stage: string;
  version: string | null;
  amountCents: number | null;
  proposal: string;
  nextStep: string;
  followUpAt: string | null;
}
export interface WhatsAppDeal extends WhatsAppDealEdit {
  version: string;
  closedAt: string | null;
}
export interface WhatsAppLead {
  chatId: string;
  name: string;
  phone: string | null;
  stage: string;
  firstAt: string;
  deal: WhatsAppDeal | null;
  adOrigin: {
    sourceType: string | null;
    sourceId: string | null;
    campaignId: string | null;
    ctwaClid: string | null;
  } | null;
}
export type WhatsAppFunnelQuery = {
  chatId?: string;
  q?: string;
  /** A stage's id, `due` or `ads`. */
  stage?: string;
  offset?: number;
};
export interface WhatsAppFunnelPage {
  funnel: WhatsAppFunnelStages;
  leads: WhatsAppLead[];
  /** `saved`: the contacts a person put in the stage. */
  totals: { stage: string; count: number; saved: number; cents: number }[];
  due: number;
  matched: number;
  next: number | null;
}

/** A file to send from a number (`sendFile`). */
export interface WhatsAppFileInput {
  chatId: string;
  file: Blob;
  fileName: string;
  caption?: string;
  /** A recording made in the app: goes as a voice message. */
  voice?: boolean;
  /** Send it as a document whatever it is (a video at its full quality). */
  asDocument?: boolean;
  /** The message it answers. */
  replyToId?: string | null;
  /** WhatsApp JIDs mentioned in the caption (groups). */
  mentions?: string[];
}

/** What a file went as; `why`: a photo or a video went as a document because it was too large, or couldn't be made. */
export interface WhatsAppFileSent {
  chatId: string;
  kind: "image" | "video" | "audio" | "document";
  why?: "too_large" | "format" | null;
  messageId?: string | null;
}

/** Where a video's picture (its first frame) loads from. */
export function whatsappThumbUrl(orgId: string, accountId: string, messageId: string, base = "") {
  const path = `/api/app/organizations/${encodeURIComponent(orgId)}/whatsapp/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/thumb`;
  return `${base.replace(/\/+$/, "")}${path}`;
}

/**
 * Where a message's file loads from: our server, which fetches it from WhatsApp. `base` is the server for the
 * phone app (`""` on the web: the same origin).
 */
export function whatsappFileUrl(
  orgId: string,
  accountId: string,
  messageId: string,
  base = "",
  options: { as?: "m4a" } = {},
) {
  const path = `/api/app/organizations/${encodeURIComponent(orgId)}/whatsapp/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/file`;
  return `${base.replace(/\/+$/, "")}${path}${options.as ? `?as=${options.as}` : ""}`;
}

/** Where a conversation's profile photo loads from (our server fetches it from WhatsApp); null when it has none. */
export function whatsappPhotoUrl(
  orgId: string,
  accountId: string,
  chat: Pick<WhatsAppChat, "id" | "photo">,
  base = "",
) {
  if (!chat.photo) return null;
  const path = `/api/app/organizations/${encodeURIComponent(orgId)}/whatsapp/accounts/${encodeURIComponent(accountId)}/chats/${encodeURIComponent(chat.id)}/photo`;
  return `${base.replace(/\/+$/, "")}${path}`;
}

/** The voices a number's agent may speak in: `on` false when the server has no voice. */
export interface WhatsAppVoices {
  on: boolean;
  default: string;
  /** The default of an agent with a feminine name; absent from a server of before 2026-12-16, which had one voice. */
  defaultFemale?: string;
  voices: WhatsAppVoice[];
}

export interface WhatsAppVoice {
  id: string;
  name: string;
  labels: string[];
  /** Absent, as what follows, from a server of before 2026-12-16. */
  group?: "recommended" | "own" | "other";
  gender?: "male" | "female";
  language?: string;
  tone?: "natural" | "calm" | "clear" | "lively" | "confident";
}

/** Where a voice's sample loads from (our server fetches it from the provider). */
export function whatsappVoicePreviewUrl(orgId: string, voiceId: string, base = "") {
  const path = `/api/app/organizations/${encodeURIComponent(orgId)}/whatsapp/voices/${encodeURIComponent(voiceId)}/preview`;
  return `${base.replace(/\/+$/, "")}${path}`;
}

export interface WhatsAppChatPage {
  chats: WhatsAppChat[];
  next: string | null;
}

export interface WhatsAppMessagePage {
  chat: WhatsAppChat;
  /** The latest first. */
  messages: WhatsAppMessage[];
  next: string | null;
}

export interface WhatsAppAccountPatch {
  label?: string;
  people?: string[];
  agentId?: string | null;
  instructions?: string;
  agentOn?: boolean;
  agentMode?: WhatsAppAgentMode;
  agentStyle?: Partial<WhatsAppAgentStyle>;
  autoReply?: Partial<WhatsAppAutoReplyConfig> | null;
  pixConfig?: WhatsAppPixConfig | null;
  kanbanBoardId?: string | null;
  teamDoug?: boolean;
  agentsStartChats?: boolean;
}

export interface WhatsAppSendInput {
  chatId?: string;
  /** With its country code: starts a conversation. */
  phone?: string;
  text: string;
  replyToId?: string | null;
  /** WhatsApp JIDs mentioned in the message (groups). */
  mentions?: string[];
  /** With `chatId`: keep a text that doesn't leave in the conversation as `failed` instead of returning 502. */
  keepFailed?: boolean;
}

/** Input to `useSendWhatsApp`: wire fields plus an optional client-only quote preview for the optimistic bubble. */
export interface WhatsAppSendVariables extends WhatsAppSendInput {
  /** Client-only preview of the quoted message (never sent over the wire). */
  quote?: WhatsAppQuote | null;
}

/** Server response from `POST …/whatsapp/accounts/{accountId}/messages`. */
export interface WhatsAppSendResult {
  chatId: string;
  failed?: boolean;
  messageId?: string;
  error?: string;
}

/** A conversation's side panel: internal details, its portal client's work, its Kanban card and media counts. */
export interface WhatsAppChatDetails {
  chat: WhatsAppChat;
  portalWork: { id: string; title: string; status: string; type: string | null }[];
  kanbanCard: {
    id: string;
    boardId: string;
    listId: string;
    listName: string;
    title: string;
    due: string | null;
    done: boolean;
  } | null;
  kanbanBoard: {
    id: string;
    name: string;
    lists: { id: string; name: string }[];
  } | null;
  mediaCounts: {
    media: number;
    docs: number;
    links: number;
  };
}

/** What the number would answer to a simulated message (`POST …/accounts/{accountId}/simulate`). */
export interface WhatsAppSimulationResult {
  source: "rule" | "ai" | "none";
  ruleKind?: "keyword" | "away" | "welcome";
  action?: "reply" | "handoff" | "wait";
  messages: string[];
  note?: string;
  voice?: boolean;
  gif?: string;
}

/**
 * What thinks on a number (`GET …/whatsapp/accounts/{id}/brain`, docs/adr/doug-0004-whatsapp-bridge.md): its agent's
 * brain view with the number's own choice in its place. The agent stays who answers; only what thinks changes here.
 */
export interface WhatsAppBrain extends AgentBrain {
  /** The number answers with an AI of its own; false: with its agent's. */
  own: boolean;
  /** The API model the picker marks: the number's, else the agent's. */
  apiModel: string;
  /** What thinks here, as an agent's `brain` line (`agentThinks`). */
  line: AgentBrainLine | null;
}

/** A pick for the number: the model picker's choice for a plan (`brain`) or the API model (`model`). */
export interface WhatsAppBrainInput {
  brain?: { brain?: BrainKind; model?: string | null; account?: string | null; effort?: string | null } | null;
  model?: string;
}

/** A new direction worked into a number's instructions (`POST …/instructions/draft`): to be read, then saved. */
export interface WhatsAppInstructionsDraft {
  /** The recording in words; empty when only text went. */
  heard: string;
  /** The whole instructions with the direction in them. */
  instructions: string;
}

/** Workspaces a WhatsApp number is shared with and other workspaces the caller manages (`doug-0172`). */
export interface WhatsAppAccountShares {
  accountId: string;
  sharedWith: { orgId: string; name: string; sharedAt: string }[];
  availableOrgs: { orgId: string; name: string }[];
}
