import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup, fireEvent, render } from "@testing-library/react";
import { LENS_SELECTOR } from "../../../packages/ui/src/brand/liquid-glass";
import { Avatar } from "../../../packages/ui/src/components/Avatar";
import { Dialog } from "../../../packages/ui/src/components/Dialog";
import { EventPill, EventPillAction } from "../../../packages/ui/src/components/EventPill";
import { MenuOverlay, MenuOverlayGroup } from "../../../packages/ui/src/components/MenuOverlay";
import { Message, MessageLookContext, MessageText } from "../../../packages/ui/src/components/Message";
import { atRule, declarations, rules } from "./built-css";

const ROOT = path.join(import.meta.dir, "../../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.renderer;
  delete document.documentElement.dataset.desktopRenderer;
  document.body.innerHTML = "";
});

describe("backdrop-filter GPU layer elimination and CPU/reduced-transparency gating", () => {
  const doug = read("packages/ui/src/styles/doug.css");
  const vidro = read("packages/ui/src/styles/vidro.css");
  const components = read("packages/ui/src/styles/components.css");
  const layout = read("apps/web/src/layout.css");
  const requestCard = read("apps/web/src/components/request-card.css");
  const desktop = read("apps/web/src/desktop.css");

  test("sidebar, nested sidebar chrome, flat headers, and auth bubbles drop redundant backdrop-filter layers", () => {
    for (const sel of [
      "[data-theme] .sidebar",
      '.sidebar:not([data-rail="true"]) .sidebar__dock',
      "[data-theme] .channel__head-text",
      "[data-theme] .channel__acts",
      "[data-theme] .dm-who",
      "[data-theme] .ac-msg__actions",
      "[data-theme] .auth__bubble",
      ".auth__bubble",
    ]) {
      const own = declarations(doug, sel).filter(([p]) => p === "backdrop-filter" || p === "-webkit-backdrop-filter");
      expect(own).toEqual([]);
    }

    // LENS_SELECTOR and doug.css glass-lens block exclude nested sidebar children and flat header pills.
    for (const removed of [
      ".sidebar__dock",
      ".sidebar__jump",
      ".sidebar__me",
      ".channel__head-text",
      ".channel__acts",
      ".dm-who",
    ]) {
      expect(LENS_SELECTOR).not.toContain(removed);
    }
    const lensRule = rules(doug).find((r) => r.selectors.some((s) => s.includes("[data-glass-lens]")));
    expect(lensRule).toBeDefined();
    for (const removed of [".sidebar__dock", ".sidebar__jump", ".sidebar__me"]) {
      expect(lensRule?.selectors.join(",")).not.toContain(removed);
    }

    // Full-viewport static panels (.sidebar, .shell__pages) in vidro.css paint translucent fill without blur(40px),
    // and .ac-composer clears host blur so only ::before blurs once.
    const panelBefore = declarations(vidro, "[data-theme] :is(.sidebar, .shell__pages, .ac-composer)::before");
    expect(panelBefore.some(([p]) => p === "backdrop-filter")).toBe(false);
    expect(declarations(vidro, "[data-theme] .ac-composer")).toContainEqual(["backdrop-filter", "none"]);
    expect(
      declarations(vidro, "[data-theme] .ac-composer::before").some(
        ([p, v]) => p === "backdrop-filter" && v.includes("blur("),
      ),
    ).toBe(true);

    // Drive preview grid tags no longer create per-card GPU blur readbacks.
    expect(declarations(layout, ".drive-pv__tag").some(([p]) => p === "backdrop-filter")).toBe(false);
  });

  test("all remaining decorative backdrop-filter rules are gated under html[data-renderer=cpu] and prefers-reduced-transparency", () => {
    for (const css of [doug, vidro, components, layout, requestCard]) {
      expect(css).toContain('html[data-renderer="cpu"]');
      expect(css).toContain("@media (prefers-reduced-transparency: reduce)");
      const reduced = atRule(css, "@media (prefers-reduced-transparency: reduce)");
      expect(reduced).toContain("-webkit-backdrop-filter: none;");
      expect(reduced).toContain("backdrop-filter: none;");
    }
    expect(desktop).toContain('html[data-renderer="cpu"] *::after');
  });
});

describe("hot-path and component :has() elimination", () => {
  const countHas = (file: string) => (stripComments(read(file)).match(/:has\(/g) ?? []).length;

  test("zero-regression component stylesheets dropped all targeted :has() selectors", () => {
    for (const zeroFile of [
      "apps/web/src/components/agents/agent-sidebar.css",
      "apps/web/src/components/ai/account-slots.css",
      "apps/web/src/components/email-letter.css",
      "apps/web/src/components/no-ai.css",
      "apps/web/src/components/strategy-cards.css",
      "apps/web/src/components/video-review/frame-mark.css",
      "apps/web/src/components/video-review/storyboard.css",
    ]) {
      expect(countHas(zeroFile)).toBe(0);
    }
    // answer-field.css keeps L73 (pinned by answer-field.test.tsx) and drops L76 (:has(~ .answer__take)).
    expect(countHas("apps/web/src/components/answer-field.css")).toBe(1);
    expect(read("apps/web/src/components/answer-field.css")).toContain(".answer__acts[data-recording] > .ac-btn");
    // calendar.css keeps L680 (pinned by spacing-radius-css.test.ts) and drops L684.
    expect(countHas("apps/web/src/pages/calendar.css")).toBe(1);
    expect(read("apps/web/src/pages/calendar.css")).toContain(
      ".cal-pop .cal-details__actions[data-has-btn] > .ac-link",
    );
    // bring-over.css drops .ac-card__action:has(> .bring-over__acts).
    expect(read("apps/web/src/components/bring-over.css")).not.toContain(".ac-card__action:has(> .bring-over__acts)");
    expect(read("apps/web/src/components/bring-over.css")).toContain(
      "[data-bring-over] > .ac-card__head > .ac-card__action",
    );
  });

  test("core stylesheets (doug, vidro, request-card, layout) replaced hot-path :has() selectors with direct attribute selectors", () => {
    const doug = read("packages/ui/src/styles/doug.css");
    const vidro = read("packages/ui/src/styles/vidro.css");
    const rq = read("apps/web/src/components/request-card.css");
    const layout = read("apps/web/src/layout.css");

    // doug.css: 34 -> 8 (:has count <= 8)
    expect(countHas("packages/ui/src/styles/doug.css")).toBeLessThanOrEqual(8);
    for (const gone of [
      ".sidebar__item:has(> .ac-avatar)",
      ".sidebar__item:has(> .ac-avatar + .sidebar__item-text > :nth-child(2))",
      ".channel__header:has(.channel__head-text)",
      ".ac-eventpill__frame:has(.ac-eventpill__actions)",
      ".dm-who__text:has(> .channel__topic)",
      ".channel-ref:has(> .channel-ref__photo)",
      ".ac-mo__wrap:has(.mo-you)",
      ".ac-msg__error-row:has(> .ac-msg__error-acts)",
      ':has(> .ac-bot:not(.ac-bot--vivo)[data-estado="trabalhando"])',
      ':has(> [data-presence="offline"])',
    ]) {
      expect(doug).not.toContain(gone);
    }

    // vidro.css: 80 -> 56 (:has count <= 56)
    expect(countHas("packages/ui/src/styles/vidro.css")).toBeLessThanOrEqual(56);
    for (const gone of [
      ".page.nt:has(> .tabs-bar)",
      ":has(~ .tabs-bar)",
      ".channel__head-text:has(> .channel__faces)",
      ".channel__head-text:has(> .channel__head-hit)",
      ".channel__head-text:has(> .channel__head-hit:hover)",
      ".thread-panel--docked:has(> .thread-panel__page > .agps)",
      ".sidebar__brand:has(> .vd-wspill--brand)",
      ".ac-msg__body:has(> .ac-msg__own-head)",
      ".ac-msg__author:has(> .vd-who)",
      ".ac-msg--agent:has(.vd-who)",
      ".ac-msg__author:not(:has(> .vd-who))",
      ".sidebar__item:has(> .ac-avatar):not([data-right-hand])",
      ".ac-eventpill__frame:has(.ac-eventpill__actions)",
      ".vd-inl:not(:has(> .vd-inl__faces))",
      '.vd-inl > [aria-hidden="true"]:has(+ .vd-inl__see)',
    ]) {
      expect(vidro).not.toContain(gone);
    }

    // request-card.css: 19 -> 11 (:has count <= 11)
    expect(countHas("apps/web/src/components/request-card.css")).toBeLessThanOrEqual(11);
    for (const gone of [
      ".rq:not(:has(.rq__foot))",
      ".rq__head:has(> .rq__name)",
      ".rq__item:has(> .rq-round)",
      ".ac-dialog__scrim:has(+ .ac-dialog.proposal-review)",
    ]) {
      expect(rq).not.toContain(gone);
    }

    // layout.css: hot sidebar, dm-who, newag, savebar selectors replaced
    for (const gone of [
      '.sidebar[data-rail="true"] .sidebar__item:has(> .sidebar__channel-abbr)',
      ".dm-who:has(> .dm-who__hit:hover)",
      ".newag__foot:has(> .newag__hint)",
      ".agp-savebar:has(> .agp-savebar__hint)",
      ".sidebar__more:has(> .ac-count)",
    ]) {
      expect(layout).not.toContain(gone);
    }
  });

  test("owning UI components emit the exact attributes and classes paired with replaced CSS rules", () => {
    // Avatar: data-still-working + data-presence on badge
    const av = render(
      <>
        <Avatar kind="agent" name="Ada" size="md" state="thinking" presence="offline" staticSvg />
        <Avatar kind="agent" name="Ada" size="md" state="idle" presence="online" staticSvg />
      </>,
    );
    const bots = [...av.container.querySelectorAll(".ac-avatar--bot")];
    expect(bots[0]?.hasAttribute("data-still-working")).toBe(true);
    expect(bots[0]?.querySelector(".ac-avatar__badge")?.getAttribute("data-presence")).toBe("offline");
    expect(bots[1]?.hasAttribute("data-still-working")).toBe(false);
    expect(bots[1]?.querySelector(".ac-avatar__badge")?.getAttribute("data-presence")).toBe("online");

    // EventPill: data-has-actions
    const ep = render(
      <>
        <EventPill mark="*" actions={<EventPillAction>Continuar</EventPillAction>}>
          Com ações
        </EventPill>
        <EventPill mark="*">Sem ações</EventPill>
      </>,
    );
    const frames = [...ep.container.querySelectorAll(".ac-eventpill__frame")];
    expect(frames[0]?.hasAttribute("data-has-actions")).toBe(true);
    expect(frames[1]?.hasAttribute("data-has-actions")).toBe(false);

    // Message: data-own-head on .ac-msg__body and data-has-who on .ac-msg & .ac-msg__author
    const msg = render(
      <MessageLookContext.Provider value={{ style: "bubbles", tone: "light", mine: "#c5ff52", names: true }}>
        <Message author="Você" time="10:00" own ownHead={<b>Você</b>}>
          <MessageText>Oi</MessageText>
        </Message>
        <Message author="Ada" time="10:01" agent hasWho>
          <MessageText>Olá</MessageText>
        </Message>
      </MessageLookContext.Provider>,
    );
    const articles = [...msg.container.querySelectorAll(".ac-msg")];
    expect(articles[0]?.querySelector(".ac-msg__body")?.hasAttribute("data-own-head")).toBe(true);
    expect(articles[0]?.hasAttribute("data-has-who")).toBe(false);
    expect(articles[1]?.hasAttribute("data-has-who")).toBe(true);
    expect(articles[1]?.querySelector(".ac-msg__author")?.hasAttribute("data-has-who")).toBe(true);

    // Dialog: scrimClassName reaches .ac-dialog__scrim without :has(+ .ac-dialog...)
    render(
      <Dialog
        open
        onOpenChange={() => {}}
        title="Proposta"
        closeLabel="Fechar"
        className="proposal-review"
        scrimClassName="proposal-review__scrim"
      >
        <p>Corpo</p>
      </Dialog>,
    );
    expect(document.querySelector(".ac-dialog__scrim.proposal-review__scrim")).not.toBeNull();

    // MenuOverlay: data-has-you and data-you on MenuOverlayGroup
    render(
      <MenuOverlay open onOpenChange={() => {}} mark="*" title="Acme" closeLabel="Fechar" hasYou>
        <MenuOverlayGroup heading="Você" you>
          <span>Item</span>
        </MenuOverlayGroup>
      </MenuOverlay>,
    );
    expect(document.querySelector(".ac-mo__wrap[data-has-you]")).not.toBeNull();
    expect(document.querySelector(".ac-mo__group[data-you]")).not.toBeNull();
  });

  test("500-row sidebar, message, and request-card mutation burst updates direct data-* selectors cleanly", () => {
    const root = document.createElement("div");
    const items: HTMLElement[] = [];
    const cards: HTMLElement[] = [];
    for (let i = 0; i < 500; i++) {
      const item = document.createElement("a");
      item.className = "sidebar__item";
      item.setAttribute("data-has-avatar", "");
      root.append(item);
      items.push(item);

      const card = document.createElement("div");
      card.className = "rq";
      card.setAttribute("data-no-foot", "");
      root.append(card);
      cards.push(card);
    }
    document.body.append(root);

    const start = performance.now();
    for (let i = 0; i < 500; i++) {
      items[i]?.setAttribute("data-two-lines", "");
      cards[i]?.removeAttribute("data-no-foot");
    }
    const matchedItems = root.querySelectorAll(".sidebar__item[data-has-avatar][data-two-lines]").length;
    const matchedCards = root.querySelectorAll(".rq:not([data-no-foot])").length;
    const elapsedMs = performance.now() - start;

    expect(matchedItems).toBe(500);
    expect(matchedCards).toBe(500);
    expect(elapsedMs).toBeLessThan(250);
    fireEvent.mouseEnter(items[0] as HTMLElement);
  });
});
