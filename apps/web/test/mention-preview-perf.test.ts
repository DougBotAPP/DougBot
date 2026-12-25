import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Agent, ApiClient, ChannelMember, Member } from "@dougbot/client";
import { ApiProvider, keys } from "@dougbot/client";
import { previewBody } from "@dougbot/client/lib/message-body";
import { en } from "@dougbot/i18n/en";
import { ptBR } from "@dougbot/i18n/pt-BR";
import type { ComposerSuggestion } from "@dougbot/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import i18next from "i18next";
import { createElement, isValidElement } from "react";
import { I18nextProvider } from "react-i18next";
import {
  clearPreviewBodyCache,
  PREVIEW_CACHE_MAX,
  previewBodyCached,
  previewBodyCacheSize,
} from "@/components/lab/preview-cache";
import { OrgProvider } from "@/components/org-context";
import { useMentionSearch } from "@/hooks/useMentionSearch";

afterEach(() => {
  cleanup();
  clearPreviewBodyCache();
});

describe("useMentionSearch pre-folded index & static leading faces", () => {
  test("preserves exact channel-first, prefix-first, accent-folded ordering and uses static AgentAvatar state='idle'", async () => {
    const i18n = i18next.createInstance();
    await i18n.init({
      lng: "pt-BR",
      fallbackLng: "pt-BR",
      resources: { "pt-BR": { translation: ptBR } },
      interpolation: { escapeValue: false },
    });

    const orgId = "org-mention-test";
    const agents: Agent[] = [
      { id: "a-ada", name: "Ada", handle: "ada", role: "Dev", listed: true, canTalk: true } as unknown as Agent,
      { id: "a-atlas", name: "Atlas", handle: "atlas", role: "Ops", listed: true, canTalk: true } as unknown as Agent,
      {
        id: "a-doug",
        name: "Doug",
        handle: "doug",
        role: "Right hand",
        builtin: "right_hand",
        listed: true,
        canTalk: true,
      } as unknown as Agent,
      {
        id: "a-muted",
        name: "Silent",
        handle: "silent",
        role: "No talk",
        listed: true,
        canTalk: false,
      } as unknown as Agent,
    ];
    const members: Member[] = [
      { userId: "u-me", name: "Walter", handle: "walter", email: "walter@acme.test", role: "owner" } as Member,
      { userId: "u-joao", name: "João", handle: "joao", email: "joao@acme.test", role: "member" } as Member,
      { userId: "u-maria", name: "Maria", handle: "maria", email: "maria@acme.test", role: "member" } as Member,
    ];
    const channelMembers: ChannelMember[] = [
      { type: "agent", id: "a-ada" },
      { type: "person", id: "u-joao" },
    ];

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } } });
    qc.setQueryData(keys.agents(orgId), agents);
    qc.setQueryData(keys.formerAgents(orgId), []);
    qc.setQueryData(keys.members(orgId), members);
    qc.setQueryData(keys.roles(orgId), { roles: [], areas: [] });

    const api = {
      agents: { list: async () => agents, former: async () => [] },
      orgs: { members: async () => members },
      roles: { list: async () => ({ roles: [], areas: [] }) },
    } as unknown as ApiClient;
    const org = { id: orgId, name: "Acme", role: "owner", permissions: ["post", "mention_everyone"] } as never;
    const me = {
      user: { id: "u-me", name: "Walter", email: "walter@acme.test", image: null },
      organizations: [org],
    } as never;

    let search!: (q: string) => ComposerSuggestion[];
    function Harness() {
      search = useMentionSearch(channelMembers, "channel", true);
      return null;
    }

    render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            ApiProvider,
            { client: api },
            createElement(OrgProvider, { org, me } as never, createElement(Harness)),
          ),
        ),
      ),
    );

    // Initial "@" query: @todos first, then in-channel (Ada, Doug [right-hand], João), then workspace (Atlas, Maria).
    // Silent (canTalk=false) and Walter (me) are excluded.
    const empty = search("");
    expect(empty.map((r) => r.key)).toEqual([
      "everyone",
      "agent:a-ada",
      "agent:a-doug",
      "person:u-joao",
      "agent:a-atlas",
      "person:u-maria",
    ]);

    // Accent-insensitive lookup ("joao" finds "João").
    expect(search("joao").map((r) => r.key)).toEqual(["person:u-joao"]);

    // Prefix matches rank ahead of substring matches within each section ("a": Ada prefix before João substring;
    // then outside channel Atlas prefix before Maria substring).
    expect(search("a").map((r) => r.key)).toEqual(["agent:a-ada", "person:u-joao", "agent:a-atlas", "person:u-maria"]);

    // Agent avatars in dropdown suggestions MUST be static (`state="idle"`) so they spawn 0 presence observers.
    const adaRow = empty.find((r) => r.key === "agent:a-ada");
    expect(isValidElement(adaRow?.leading)).toBe(true);
    const leadingEl = adaRow?.leading as { props?: { state?: string } } | undefined;
    expect(leadingEl?.props?.state).toBe("idle");
  });
});

describe("LabSidebar previewBodyCached bounded LRU", () => {
  test("matches previewBody across locales, media kinds, and meta payloads, and enforces PREVIEW_CACHE_MAX", async () => {
    const i18nPt = i18next.createInstance();
    await i18nPt.init({ lng: "pt-BR", resources: { "pt-BR": { translation: ptBR } } });
    const i18nEn = i18next.createInstance();
    await i18nEn.init({ lng: "en", resources: { en: { translation: en } } });
    const tPt = i18nPt.t.bind(i18nPt);
    const tEn = i18nEn.t.bind(i18nEn);

    const cases: Array<[string, Record<string, unknown> | null, unknown]> = [
      ["**Olá** @ada", null, undefined],
      ["", { media: { kind: "sticker" } }, undefined],
      ["", null, "gif"],
      ["foto.png", null, "photo"],
      ["", { voice: { durationSec: 12 } }, "voice"],
      ["Done.", { bodyCode: "done" }, undefined],
    ];

    for (const [text, meta, mediaKind] of cases) {
      expect(previewBodyCached(tPt, "pt-BR", text, meta, mediaKind)).toBe(previewBody(tPt, text, meta, mediaKind));
      expect(previewBodyCached(tEn, "en", text, meta, mediaKind)).toBe(previewBody(tEn, text, meta, mediaKind));
    }

    // Distinct locales must not collide.
    expect(previewBodyCached(tPt, "pt-BR", "", { media: { kind: "sticker" } })).not.toBe(
      previewBodyCached(tEn, "en", "", { media: { kind: "sticker" } }),
    );

    // Bounded LRU: inserting more than PREVIEW_CACHE_MAX stays capped.
    clearPreviewBodyCache();
    for (let i = 0; i < PREVIEW_CACHE_MAX + 120; i++) {
      previewBodyCached(tPt, "pt-BR", `mensagem ${i}`, null);
    }
    expect(previewBodyCacheSize()).toBe(PREVIEW_CACHE_MAX);
  });
});
