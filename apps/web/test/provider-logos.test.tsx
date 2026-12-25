import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { ExecutorMark } from "@/components/missions/MissionBits";
import { createFakeApi, ORG_ID, seedLegacyState, seedState } from "./fake-api";
import { proceed, startAs, title } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const open = async (path: string, state = seedLegacyState()) => {
  await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(8);
  // DougBot opens an agent's DM with its side panel beside it, whose Como pensa says how it thinks: the header's own
  // line is there once the panel is closed.
  const toggle = document.querySelector(".dm-side-toggle");
  if (toggle?.getAttribute("aria-pressed") === "true") {
    await act(async () => fireEvent.click(toggle));
    await settle(3);
  }
  return state;
};
/** The marks drawn inside an element, by id (`data-mark`). */
const marks = (el: Element) => [...el.querySelectorAll<HTMLElement>(".ac-brand")].map((m) => m.dataset.mark);

describe("provider marks where a provider is named", () => {
  test("Settings › keys: each key by its provider's mark; the add dialog's providers too", async () => {
    const state = seedState();
    state.credentials.push({
      id: "cred-2",
      provider: "openai",
      label: "OpenAI do time",
      keyHint: "9a1b",
      createdAt: new Date().toISOString(),
      revokedAt: null,
    });
    await open("settings/keys", state);
    const keys = screen().getByRole("region", { name: "Chaves de provedor" });
    const row = (label: string) => within(keys).getByText(label).closest(".ac-list__row") as HTMLElement;
    expect(marks(row("Claude da Acme"))).toEqual(["claude"]);
    expect(marks(row("OpenAI do time"))).toEqual(["openai"]);

    await act(async () => fireEvent.click(within(keys).getByRole("button", { name: "Adicionar chave" })));
    const add = screen().getByRole("dialog", { name: "Adicionar chave de API" });
    const trigger = within(add).getByRole("combobox", { name: "Provedor" });
    expect(marks(trigger)).toEqual(["claude"]);
    // Where to get a key, next to the field.
    const site = within(add).getByRole("link", { name: "Crie a chave em platform.claude.com/settings/keys." });
    expect(site.getAttribute("href")).toBe("https://platform.claude.com/settings/keys");
    trigger.focus();
    await act(async () => fireEvent.keyDown(trigger, { key: "Enter" }));
    expect(marks(screen().getByRole("option", { name: "OpenAI" }))).toEqual(["openai"]);
    // The most used first, Gemini by Google's own sparkle.
    expect(
      screen()
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([
      "Claude",
      "OpenAI",
      "Gemini",
      "OpenRouter",
      "DeepSeek",
      "Kimi",
      "Z.ai",
      "MiniMax",
      "Muse",
      "Command Code",
      "OpenDesign",
      // A workspace's own endpoint (ADR 0146), its line under its name.
      expect.stringContaining("Outro provedor"),
    ]);
    expect(marks(screen().getByRole("option", { name: "OpenDesign" }))).toEqual(["opendesign"]);
    expect(marks(screen().getByRole("option", { name: "Muse" }))).toEqual(["meta"]);
    const gemini = screen().getByRole("option", { name: "Gemini" });
    expect(marks(gemini)).toEqual(["gemini"]);
    expect(gemini.querySelector(".ac-brand img")?.getAttribute("src")).toBe("/brands/gemini.png");
    // OpenRouter's glyph, in the theme's ink like OpenAI's.
    expect(marks(screen().getByRole("option", { name: "OpenRouter" }))).toEqual(["openrouter"]);
  });

  test("Criar agente: each model in Quem pensa wears its provider's mark, under its provider's name", async () => {
    await open("agents/new");
    await startAs("Assistente");
    await proceed(4);
    expect(title()).toBe("Modelo e orçamento");
    await act(async () => fireEvent.click(screen().getByRole("combobox", { name: "Quem pensa" })));
    const option = (name: RegExp) => screen().getAllByRole("option", { name })[0] as Element;
    expect(
      option(/^Claude Sonnet 5\.5/)
        .closest("[role='group']")
        ?.getAttribute("aria-label"),
    ).toBe("Claude");
    expect(marks(option(/^Claude Sonnet 5\.5/))).toEqual(["claude"]);
    expect(marks(option(/^GPT-5/))).toEqual(["openai"]);
  });

  test("missions: Claude Code and Codex by their makers' marks", () => {
    const { container } = render(
      <>
        <ExecutorMark executor="claude" />
        <ExecutorMark executor="codex" />
      </>,
    );
    expect(marks(container)).toEqual(["claude", "openai"]);
  });
});
