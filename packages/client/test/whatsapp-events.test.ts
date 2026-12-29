import { describe, expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import { applyWhatsAppEvent, isWhatsAppChatsListKey } from "../src/whatsapp/events";

const ORG = "org-1";
const ACC = "acc-1";
const OTHER_ACC = "acc-2";
const CHAT = "chat-1";
const OTHER_CHAT = "chat-2";

function seedQueries(qc: QueryClient) {
  const all = {
    overview: keys.whatsappOverview(ORG),
    chatsPlain: keys.whatsappChats(ORG, ACC),
    chatsFiltered: keys.whatsappChats(ORG, ACC, { q: "ana", filter: "unread" }),
    otherAccountChats: keys.whatsappChats(ORG, OTHER_ACC),
    messages: keys.whatsappMessages(ORG, ACC, CHAT),
    otherMessages: keys.whatsappMessages(ORG, ACC, OTHER_CHAT),
    details: keys.whatsappChatDetails(ORG, ACC, CHAT),
    otherDetails: keys.whatsappChatDetails(ORG, ACC, OTHER_CHAT),
    mediaPhotos: keys.whatsappChatMedia(ORG, ACC, CHAT, "media"),
    mediaLinks: keys.whatsappChatMedia(ORG, ACC, CHAT, "links"),
    accountFiles: keys.whatsappAccountFiles(ORG, ACC),
    accountFilesFiltered: keys.whatsappAccountFiles(ORG, ACC, "pdf"),
    stickers: keys.whatsappStickers(ORG, ACC),
    quickReplies: keys.whatsappQuickReplies(ORG, ACC),
    groupConfig: keys.whatsappGroupConfig(ORG, CHAT),
    groupInfo: keys.whatsappGroupInfo(ORG, CHAT),
    voices: keys.whatsappVoices(ORG),
    clients: keys.whatsappClients(ORG),
    brain: keys.whatsappBrain(ORG, ACC),
  };
  for (const key of Object.values(all)) qc.setQueryData(key, {});
  const stale = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated === true;
  return { all, stale };
}

describe("applyWhatsAppEvent scoped invalidation", () => {
  test("isWhatsAppChatsListKey matches list queries only, never nested chat/details/media keys", () => {
    expect(isWhatsAppChatsListKey(keys.whatsappChats(ORG, ACC), ORG, ACC)).toBe(true);
    expect(isWhatsAppChatsListKey(keys.whatsappChats(ORG, ACC, { q: "hi", filter: "unread" }), ORG, ACC)).toBe(true);
    expect(isWhatsAppChatsListKey(keys.whatsappChats(ORG, OTHER_ACC), ORG, ACC)).toBe(false);
    expect(isWhatsAppChatsListKey(keys.whatsappMessages(ORG, ACC, CHAT), ORG, ACC)).toBe(false);
    expect(isWhatsAppChatsListKey(keys.whatsappChatDetails(ORG, ACC, CHAT), ORG, ACC)).toBe(false);
    expect(isWhatsAppChatsListKey(keys.whatsappChatMedia(ORG, ACC, CHAT, "media"), ORG, ACC)).toBe(false);
  });

  test("text message or delivery receipt invalidates only overview, account chat lists, and that chat's messages", () => {
    const qc = new QueryClient();
    const { all, stale } = seedQueries(qc);

    expect(applyWhatsAppEvent(qc, ORG, { type: "other.event" })).toBe(false);
    expect(
      applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC, chatId: CHAT } as { type: string }),
    ).toBe(true);

    expect(stale(all.overview)).toBe(true);
    expect(stale(all.chatsPlain)).toBe(true);
    expect(stale(all.chatsFiltered)).toBe(true);
    expect(stale(all.messages)).toBe(true);

    // Unrelated chats, details regex scan, media, quickReplies, stickers, groupInfo, voices, clients stay untouched.
    expect(stale(all.otherAccountChats)).toBe(false);
    expect(stale(all.otherMessages)).toBe(false);
    expect(stale(all.details)).toBe(false);
    expect(stale(all.otherDetails)).toBe(false);
    expect(stale(all.mediaPhotos)).toBe(false);
    expect(stale(all.mediaLinks)).toBe(false);
    expect(stale(all.accountFiles)).toBe(false);
    expect(stale(all.accountFilesFiltered)).toBe(false);
    expect(stale(all.stickers)).toBe(false);
    expect(stale(all.quickReplies)).toBe(false);
    expect(stale(all.groupConfig)).toBe(false);
    expect(stale(all.groupInfo)).toBe(false);
    expect(stale(all.voices)).toBe(false);
    expect(stale(all.clients)).toBe(false);
    expect(stale(all.brain)).toBe(false);
  });

  test("meta scope refreshes chat details without triggering quickReplies, stickers, or groupInfo refetches", () => {
    const qc = new QueryClient();
    const { all, stale } = seedQueries(qc);

    applyWhatsAppEvent(qc, ORG, {
      type: "whatsapp.changed",
      accountId: ACC,
      chatId: CHAT,
      scope: "meta",
    } as { type: string });

    expect(stale(all.overview)).toBe(true);
    expect(stale(all.chatsPlain)).toBe(true);
    expect(stale(all.messages)).toBe(true);
    expect(stale(all.details)).toBe(true);
    expect(stale(all.otherDetails)).toBe(false);
    expect(stale(all.mediaPhotos)).toBe(false);
    expect(stale(all.quickReplies)).toBe(false);
    expect(stale(all.stickers)).toBe(false);
    expect(stale(all.groupInfo)).toBe(false);
  });

  test("media scope refreshes details, media tabs, account files, and stickers", () => {
    const qc = new QueryClient();
    const { all, stale } = seedQueries(qc);

    applyWhatsAppEvent(qc, ORG, {
      type: "whatsapp.changed",
      accountId: ACC,
      chatId: CHAT,
      scope: "media",
    } as { type: string });

    expect(stale(all.overview)).toBe(true);
    expect(stale(all.chatsPlain)).toBe(true);
    expect(stale(all.messages)).toBe(true);
    expect(stale(all.details)).toBe(true);
    expect(stale(all.mediaPhotos)).toBe(true);
    expect(stale(all.mediaLinks)).toBe(true);
    expect(stale(all.accountFiles)).toBe(true);
    expect(stale(all.accountFilesFiltered)).toBe(true);
    expect(stale(all.stickers)).toBe(true);
    expect(stale(all.quickReplies)).toBe(false);
    expect(stale(all.groupInfo)).toBe(false);
  });

  test("group scope refreshes group config and group info alongside chat details", () => {
    const qc = new QueryClient();
    const { all, stale } = seedQueries(qc);

    applyWhatsAppEvent(qc, ORG, {
      type: "whatsapp.changed",
      accountId: ACC,
      chatId: CHAT,
      scope: "group",
    } as { type: string });

    expect(stale(all.details)).toBe(true);
    expect(stale(all.groupConfig)).toBe(true);
    expect(stale(all.groupInfo)).toBe(true);
    expect(stale(all.quickReplies)).toBe(false);
    expect(stale(all.stickers)).toBe(false);
  });

  test("account-level events (no chatId or scope='account') invalidate the full whatsapp prefix", () => {
    const qc = new QueryClient();
    const { all, stale } = seedQueries(qc);

    applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC } as { type: string });
    for (const key of Object.values(all)) expect(stale(key)).toBe(true);
  });

  test("bursts of events coalesce with merged scope bitmasks (group + media preserved) and cancelRefetch: false", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetches = { messages: 0, details: 0, groupInfo: 0, media: 0 };
    const mk = (name: keyof typeof fetches) => async () => {
      fetches[name]++;
      await Bun.sleep(10);
      return {};
    };
    const obs = [
      new QueryObserver(qc, { queryKey: keys.whatsappMessages(ORG, ACC, CHAT), queryFn: mk("messages") }),
      new QueryObserver(qc, { queryKey: keys.whatsappChatDetails(ORG, ACC, CHAT), queryFn: mk("details") }),
      new QueryObserver(qc, { queryKey: keys.whatsappGroupInfo(ORG, CHAT), queryFn: mk("groupInfo") }),
      new QueryObserver(qc, { queryKey: keys.whatsappChatMedia(ORG, ACC, CHAT, "media"), queryFn: mk("media") }),
    ];
    const offs = obs.map((o) => o.subscribe(() => {}));
    await Bun.sleep(30);
    fetches.messages = fetches.details = fetches.groupInfo = fetches.media = 0;

    // Leading event is "message", followed immediately by 25 burst events mixing message, meta, group, and media.
    applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC, chatId: CHAT, scope: "message" } as {
      type: string;
    });
    for (let i = 0; i < 20; i++) {
      applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC, chatId: CHAT, scope: "message" } as {
        type: string;
      });
    }
    applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC, chatId: CHAT, scope: "group" } as {
      type: string;
    });
    applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC, chatId: CHAT, scope: "media" } as {
      type: string;
    });

    // Leading edge fired immediately only for message scope; group & media wait for the single trailing flush.
    await Bun.sleep(30);
    expect(fetches.messages).toBe(1);
    expect(fetches.details).toBe(0);
    expect(fetches.groupInfo).toBe(0);
    expect(fetches.media).toBe(0);

    // After the 200ms burst window closes, one merged flush refreshes all accumulated scopes.
    await Bun.sleep(240);
    expect(fetches.messages).toBe(2);
    expect(fetches.details).toBe(1);
    expect(fetches.groupInfo).toBe(1);
    expect(fetches.media).toBe(1);

    for (const off of offs) off();
    qc.clear();
  });

  test("an account-level event cancels queued per-chat trailing flushes for the same org", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let msgFetches = 0;
    const obs = new QueryObserver(qc, {
      queryKey: keys.whatsappMessages(ORG, ACC, CHAT),
      queryFn: async () => ++msgFetches,
    });
    const off = obs.subscribe(() => {});
    await Bun.sleep(20);
    msgFetches = 0;

    // Two chat events open a trailing flush; an account-level event right after supersedes it.
    applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC, chatId: CHAT, scope: "message" } as {
      type: string;
    });
    applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC, chatId: CHAT, scope: "message" } as {
      type: string;
    });
    await Bun.sleep(20);
    expect(msgFetches).toBe(1);

    applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", accountId: ACC, scope: "account" } as { type: string });
    await Bun.sleep(260);
    // 1 from chat leading + 1 from account leading, 0 redundant trailing flush from chat.
    expect(msgFetches).toBe(2);

    off();
    qc.clear();
  });
});
