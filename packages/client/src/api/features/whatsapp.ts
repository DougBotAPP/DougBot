import type { WhatsAppFileSent, WhatsAppInstructionsDraft } from "../../whatsapp/types";
import { enc } from "../http";
import { type FeatureApiContract, type FeatureApiDeps, org } from "./shared";

export function createWhatsappFeatures({ request, files }: FeatureApiDeps) {
  return {
    whatsapp: {
      overview: (orgId) => request(`${org(orgId)}/whatsapp`),
      connect: (orgId, label) => request(`${org(orgId)}/whatsapp/accounts`, { json: { label } }),
      reconnect: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/reconnect`, { json: {} }),
      update: (orgId, accountId, patch) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}`, { method: "PATCH", json: patch }),
      remove: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}`, {
          method: "DELETE",
        }),
      chats: (orgId, accountId, before, options) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats`, {
          query: {
            before: before || undefined,
            q: options?.q?.trim() || undefined,
            filter: options?.filter && options.filter !== "all" ? options.filter : undefined,
          },
        }),
      messages: (orgId, accountId, chatId, before) =>
        request(
          `${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/messages${before ? `?before=${enc(before)}` : ""}`,
        ),
      send: (orgId, accountId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages`, { json: input }),
      read: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/read`, {
          json: {},
        }),
      typing: (orgId, accountId, chatId, typing, recording) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/typing`, {
          json: recording ? { typing, recording } : { typing },
        }),
      sendFile: (orgId, accountId, input, upload) => {
        // The fields first: the server reads them before the file, which goes to its disk as it arrives.
        const form = new FormData();
        form.append("chatId", input.chatId);
        if (input.caption) form.append("caption", input.caption);
        if (input.voice) form.append("voice", "true");
        if (input.asDocument) form.append("as", "document");
        if (input.replyToId) form.append("replyToId", input.replyToId);
        if (input.mentions?.length) form.append("mentions", JSON.stringify(input.mentions));
        form.append("file", input.file, input.fileName);
        return files.upload<WhatsAppFileSent>(
          `${org(orgId)}/whatsapp/accounts/${enc(accountId)}/files`,
          form,
          "POST",
          upload ?? {},
        );
      },
      react: (orgId, accountId, messageId, emoji) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}/reaction`, {
          json: { emoji },
        }),
      deleteMessage: (orgId, accountId, messageId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}`, {
          method: "DELETE",
        }),
      forward: (orgId, accountId, messageId, chatIds) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}/forward`, {
          json: { chatIds },
        }),
      stickers: (orgId, accountId) => request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/stickers`),
      sendSticker: (orgId, accountId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/stickers`, { json: input }),
      olderHistory: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/history`, {
          json: {},
        }),
      chatAgent: (orgId, accountId, chatId, on, pauseMinutes) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/agent`, {
          json: pauseMinutes === undefined ? { on } : { on, pauseMinutes },
        }),
      chatContact: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/contact`, {
          method: "PUT",
          json: input,
        }),
      groupConfig: (orgId, chatId) => request(`${org(orgId)}/whatsapp/chats/${enc(chatId)}/group-config`),
      setGroupConfig: (orgId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/chats/${enc(chatId)}/group-config`, {
          method: "PUT",
          json: input,
        }),
      groupInfo: (orgId, chatId) => request(`${org(orgId)}/whatsapp/chats/${enc(chatId)}/group-info`),
      shares: (orgId, accountId) => request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/shares`),
      shareAccount: (orgId, accountId, targetOrgId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/shares`, {
          json: { targetOrgId },
        }),
      unshareAccount: (orgId, accountId, targetOrgId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/shares/${enc(targetOrgId)}`, {
          method: "DELETE",
        }),
      setGroupWorkspace: (orgId, accountId, chatId, targetOrgId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/workspace`, {
          method: "PUT",
          json: { targetOrgId },
        }),
      linkCode: (orgId) => request(`${org(orgId)}/whatsapp/link-code`, { json: {} }),
      clients: (orgId) => request(`${org(orgId)}/whatsapp/clients`),
      voices: (orgId) => request(`${org(orgId)}/whatsapp/voices`),
      brain: (orgId, accountId) => request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/brain`),
      setBrain: (orgId, accountId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/brain`, {
          method: "PUT",
          json: input,
        }),
      clearBrain: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/brain`, { method: "DELETE" }),
      draftInstructions: (orgId, accountId, input) => {
        const form = new FormData();
        if (input.text) form.set("text", input.text);
        if (input.current !== undefined) form.set("current", input.current);
        if (input.audio) {
          form.set("audio", input.audio.file, input.audio.fileName);
          if (input.audio.seconds) form.set("seconds", String(input.audio.seconds));
        }
        return files.upload<WhatsAppInstructionsDraft>(
          `${org(orgId)}/whatsapp/accounts/${enc(accountId)}/instructions/draft`,
          form,
        );
      },
      connectMeta: (orgId, input) => request(`${org(orgId)}/whatsapp/accounts/meta`, { json: input }),
      funnel: (orgId, accountId, query) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/funnel`, { query }),
      saveDeal: (orgId, accountId, chatId, json) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/deal`, { method: "PUT", json }),
      chatDetails: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/details`),
      updateChatMeta: (orgId, accountId, chatId, patch) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/meta`, {
          method: "PATCH",
          json: patch,
        }),
      chatMedia: (orgId, accountId, chatId, tab) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/media`, { query: { tab } }),
      createKanbanCard: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/kanban-card`, { json: input }),
      suggestReply: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/suggest`, { json: input }),
      sendSuggestion: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/suggestion/send`, {
          json: input,
        }),
      dismissSuggestion: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/suggestion`, {
          method: "DELETE",
        }),
      generateDossier: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/dossier`, { json: {} }),
      sendPix: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/pix`, { json: input }),
      sendDriveFile: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/drive-file`, { json: input }),
      accountFiles: (orgId, accountId, options) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/files`, {
          query:
            options?.q || options?.limit
              ? { ...(options.q ? { q: options.q } : {}), ...(options.limit ? { limit: String(options.limit) } : {}) }
              : undefined,
        }),
      sendMessageFile: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/message-file`, { json: input }),
      handoff: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/handoff`, { json: input }),
      sendVoiceText: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/voice-text`, { json: input }),
      retryMessage: (orgId, accountId, messageId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}/retry`, { json: {} }),
      transcribeMessage: (orgId, accountId, messageId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}/transcribe`, {
          json: {},
        }),
      simulate: (orgId, accountId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/simulate`, {
          json: input,
        }),
      quickReplies: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/quick-replies`, {
          query: accountId ? { accountId } : {},
        }),
      createQuickReply: (orgId, input) => request(`${org(orgId)}/whatsapp/quick-replies`, { json: input }),
      updateQuickReply: (orgId, replyId, patch) =>
        request(`${org(orgId)}/whatsapp/quick-replies/${enc(replyId)}`, {
          method: "PATCH",
          json: patch,
        }),
      deleteQuickReply: (orgId, replyId) =>
        request(`${org(orgId)}/whatsapp/quick-replies/${enc(replyId)}`, { method: "DELETE" }),
    },
  } satisfies FeatureApiContract;
}
