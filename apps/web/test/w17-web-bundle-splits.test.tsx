import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { I18nextProvider } from "react-i18next";
import { OpenPage, Step, StepTitle } from "@/components/ai/AddAccountFlow";
import {
  OpenPage as LeafOpenPage,
  Step as LeafStep,
  StepTitle as LeafStepTitle,
} from "@/components/ai/add-account-steps";
import { ConnectorCatalogDialog } from "@/components/ConnectorCatalog";
import { DatabaseIcon as ReexportedDatabaseIcon } from "@/components/DatabaseConnect";
import { DatabaseIcon } from "@/components/database-icon";
import { RichView, richViewOf } from "@/components/live/rich";
import { MailIcon, mailAuthKind, mailChoices } from "@/components/mail-icon";
import { createI18n } from "@/i18n";
import { CATALOG, createFakeApi, seedState } from "./fake-api";
import { MAIL_PROVIDERS } from "./fakes/mail";
import { endExit, exitsLast, renderPage, screen, settle } from "./render";

afterEach(() => cleanup());

const SRC = join(import.meta.dir, "../src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

/** Non-type static value imports in a source file (ignores `import type ...` and dynamic `import(...)`). */
function runtimeStaticImports(rel: string): string[] {
  const code = readSrc(rel);
  const out: string[] = [];
  for (const m of code.matchAll(/^import\s+(?!type\b)[\s\S]*?from\s+"([^"]+)";/gm)) {
    const spec = m[1];
    if (spec) out.push(spec);
  }
  return out;
}

describe("web bundle split boundaries", () => {
  test("agent tabs and catalog import leaf icons instead of full connect wizards", () => {
    expect(runtimeStaticImports("pages/agent/FilesTab.tsx")).not.toContain("@/components/drive/DrivePreview");
    expect(readSrc("pages/agent/FilesTab.tsx")).toContain('import("@/components/drive/DrivePreview")');

    expect(runtimeStaticImports("pages/agent/DatabaseAccess.tsx")).toContain("@/components/database-icon");
    expect(runtimeStaticImports("pages/agent/DatabaseAccess.tsx")).not.toContain("@/components/DatabaseConnect");

    expect(runtimeStaticImports("pages/agent/MailAccess.tsx")).toContain("@/components/mail-icon");
    expect(runtimeStaticImports("pages/agent/MailAccess.tsx")).not.toContain("@/components/MailConnect");

    const catalogImports = runtimeStaticImports("components/ConnectorCatalog.tsx");
    expect(catalogImports).toContain("@/components/database-icon");
    expect(catalogImports).toContain("@/components/mail-icon");
    expect(catalogImports).not.toContain("@/components/DatabaseConnect");
    expect(catalogImports).not.toContain("@/components/MailConnect");
  });

  test("Connectors lazily loads closed wizards and dialogs without static wizard imports", () => {
    const imports = runtimeStaticImports("components/Connectors.tsx");
    expect(imports).toContain("@/components/connector-icon");
    expect(imports).toContain("@/components/mail-icon");
    for (const heavy of [
      "@/components/ConnectFlow",
      "@/components/ConnectorCatalog",
      "@/components/DatabaseConnect",
      "@/components/MailConnect",
      "@/components/XReplies",
    ]) {
      expect(imports).not.toContain(heavy);
    }
    const code = readSrc("components/Connectors.tsx");
    expect(code).toContain("useEverOpened");
    expect(code).toContain('import("@/components/ConnectFlow")');
    expect(code).toContain('import("@/components/ConnectorCatalog")');
    expect(code).toContain('import("@/components/DatabaseConnect")');
    expect(code).toContain('import("@/components/MailConnect")');
    expect(code).toContain('import("@/components/XReplies")');
  });

  test("AI key cards, AiAccounts, and RightHandSettings decouple heavy flows", () => {
    expect(runtimeStaticImports("components/ai/Jev.tsx")).toContain("./add-account-steps");
    expect(runtimeStaticImports("components/ai/Jev.tsx")).not.toContain("./AddAccountFlow");

    expect(runtimeStaticImports("components/GifKeyCard.tsx")).toContain("@/components/ai/add-account-steps");
    expect(runtimeStaticImports("components/GifKeyCard.tsx")).not.toContain("@/components/ai/AddAccountFlow");

    expect(runtimeStaticImports("components/ai/AiAccounts.tsx")).not.toContain("./AddAccountFlow");
    expect(readSrc("components/ai/AiAccounts.tsx")).toContain('import("./AddAccountFlow")');

    expect(runtimeStaticImports("components/RightHandSettings.tsx")).not.toContain("@/components/RightHandBrainDialog");
    expect(readSrc("components/RightHandSettings.tsx")).toContain('import("@/components/RightHandBrainDialog")');
  });

  test("RichText decouples ProseMirror runtime imports and marks top-level helpers pure", () => {
    const richTextImports = runtimeStaticImports("components/live/rich/RichText.tsx");
    for (const pm of ["prosemirror-state", "prosemirror-view", "prosemirror-model", "y-prosemirror"]) {
      expect(richTextImports).not.toContain(pm);
    }
    expect(readSrc("components/live/rich/RichText.tsx")).toContain('import("./RichTextEditor")');
    expect(readSrc("components/live/rich/rich-views.ts")).toContain("/* @__PURE__ */ new WeakMap");
    expect(readSrc("components/live/rich/cursors.ts")).toContain("/* @__PURE__ */ new PluginKey");
    expect(readSrc("components/live/rich/undo.ts")).toContain("/* @__PURE__ */ new PluginKey");
    expect(readSrc("components/live/rich/commands.ts")).not.toContain("const { marks: M, nodes: N } = richSchema");
  });

  test("DevLinks and WhatsAppDialogs lazily load ConnectFlow and ModelPickerButton", () => {
    expect(runtimeStaticImports("components/dev/DevLinks.tsx")).not.toContain("@/components/ConnectFlow");
    expect(readSrc("components/dev/DevLinks.tsx")).toContain('import("@/components/ConnectFlow")');

    expect(runtimeStaticImports("components/whatsapp/WhatsAppDialogs.tsx")).not.toContain(
      "@/components/ai/ModelPicker",
    );
    expect(readSrc("components/whatsapp/WhatsAppDialogs.tsx")).toContain('import("@/components/ai/ModelPicker")');
  });
});

describe("extracted leaf exports and lazy dialog behavior", () => {
  test("leaf modules preserve re-exports and icon/choice behavior", () => {
    expect(ReexportedDatabaseIcon).toBe(DatabaseIcon);
    expect(OpenPage).toBe(LeafOpenPage);
    expect(Step).toBe(LeafStep);
    expect(StepTitle).toBe(LeafStepTitle);

    expect(mailChoices(undefined)).toEqual([]);
    expect(mailChoices(MAIL_PROVIDERS)).toEqual(["gmail", "outlook", "icloud", "other"]);
    expect(mailAuthKind("gmail")).toBe("oneClick");
    expect(mailAuthKind("outlook")).toBe("oneClick");
    expect(mailAuthKind("icloud")).toBe("appPassword");
    expect(mailAuthKind("other")).toBe("appPassword");

    const i18n = createI18n("pt-BR");
    const dbTile = render(<DatabaseIcon size="lg" />).container.firstElementChild as HTMLElement;
    expect(dbTile.classList.contains("connector-icon--lg")).toBe(true);
    expect(dbTile.querySelector("img")?.getAttribute("src")).toBeTruthy();

    const mailTile = render(
      <I18nextProvider i18n={i18n}>
        <MailIcon choice="other" size="lg" />
      </I18nextProvider>,
    ).container.firstElementChild as HTMLElement;
    expect(mailTile.classList.contains("connector-icon--lg")).toBe(true);
    expect(mailTile.classList.contains("connector-icon--mono")).toBe(true);
  });

  test("RichView renders synchronously and richViewOf returns null outside an editor", () => {
    const { container } = render(<RichView doc={[{ runs: [{ text: "Olá", bold: true }] }]} />);
    expect(container.querySelector("strong")?.textContent).toBe("Olá");
    expect(richViewOf(null)).toBeNull();
    expect(richViewOf(container)).toBeNull();
  });

  test("ConnectorCatalogDialog skips work while closed, computes single-pass counts on open, and preserves Radix exit", async () => {
    const api = createFakeApi(seedState({ connections: [] }));
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen((v) => !v)}>
            toggle-catalog
          </button>
          <ConnectorCatalogDialog
            open={open}
            onOpenChange={setOpen}
            connectors={CATALOG.connectors}
            connected={new Set(["github"])}
            onPick={() => {}}
            onOther={() => {}}
            database={{ connected: false, onPick: () => {} }}
          />
        </>
      );
    }

    await renderPage(<Harness />, { api, org: true });
    await settle(2);
    // Closed on mount: returns null with zero dialog DOM mounted.
    expect(screen().queryByRole("dialog")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Enable Radix exit-animation persistence before opening and closing.
    exitsLast();
    await act(async () => {
      fireEvent.click(screen().getByRole("button", { name: "toggle-catalog" }));
    });
    await settle(2);
    const dialog = screen().getByRole("dialog", { name: "Conectar um app" });
    const nav = within(dialog).getByRole("navigation", { name: "Categorias" });
    const countByName = new Map(
      [...nav.querySelectorAll(".catalog__cat")].map((btn) => [
        btn.querySelector(".catalog__cat-name")?.textContent ?? "",
        Number(btn.querySelector(".catalog__cat-count")?.textContent ?? "0"),
      ]),
    );
    expect(countByName.get("Conectados")).toBe(1);
    const total = countByName.get("Todos") ?? 0;
    expect(total).toBeGreaterThan(1);
    const categorySum = [...countByName.entries()]
      .filter(([name]) => name !== "Todos" && name !== "Conectados")
      .reduce((sum, [, n]) => sum + n, 0);
    expect(categorySum).toBe(total);

    // Close: everOpened keeps the dialog mounted through Radix's exit transition.
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Fechar" }));
    });
    await settle(2);
    const exiting = document.querySelector('[role="dialog"][data-state="closed"]');
    expect(exiting).not.toBeNull();
    await endExit(exiting as Element);
    expect(screen().queryByRole("dialog")).toBeNull();
  });
});
