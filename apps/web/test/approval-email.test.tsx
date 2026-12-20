import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup } from "@testing-library/react";
import { ApprovalDetailsDialog } from "@/pages/ApprovalsPage";
import { createFakeApi, ENG_ID, type FakeState, ORG_ID, seedState } from "./fake-api";
import { renderApp, renderPage, screen, settle } from "./render";

/** An email's request shows as the email it is, whichever app sends it, with its files (ui-polish rule 90). */

afterEach(() => cleanup());

type Email = NonNullable<FakeState["approvals"][number]["email"]>;
const LONG = `relatorio_trimestral_consolidado_${"com_um_nome_que_nao_quebra_".repeat(4)}final.pdf`;

const withEmail = (over: Partial<Email>) => {
  const state = seedState();
  const first = state.approvals[0];
  if (!first) throw new Error("no approval");
  first.connector = "resend";
  first.tool = "resend_send-email";
  first.expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
  first.email = {
    verb: "send",
    mailbox: "Resend",
    provider: "Resend",
    from: "Acme Financeiro <financeiro@acme.com>",
    to: ["ana.ribeiro@example.com", "contas.a.pagar@example.com"],
    cc: ["diretoria@example.com"],
    bcc: [],
    replyTo: ["contato@acme.com"],
    subject: "Fatura 42 da Acme: Marketing Digital 2026",
    body: "Olá, Ana.\n\nEspero que esteja bem.\n\nSegue em anexo a Fatura 42, no valor de R$ 1.000,00, referente aos serviços de marketing digital, com vencimento em 31 de dezembro de 2026.\n\nQualquer dúvida, é só responder este e-mail.\n\nAtenciosamente,\nAcme Financeiro",
    original: null,
    files: [{ name: "Fatura_42.pdf", contentType: "application/pdf", bytes: 93_184, artifactId: null }],
    ...over,
  };
  first.why = "Este envio entrega à cliente a fatura que ela pediu, com o arquivo em anexo, e abre a cobrança.";
  const at = (seconds: number) => new Date(Date.parse(first.createdAt) - seconds * 1000).toISOString();
  const call = (seq: number, name: string, seconds: number) => [
    { seq, kind: "tool_call" as const, data: { toolUseId: `c${seq}`, name, input: {} }, createdAt: at(seconds) },
    { seq: seq + 1, kind: "tool_result" as const, data: { toolUseId: `c${seq}` }, createdAt: at(seconds - 1) },
  ];
  if (first.runId)
    state.runSteps = {
      [first.runId]: [
        ...call(1, "search_context", 90),
        ...call(3, "read_wiki_page", 60),
        ...call(5, "create_artifact", 20),
      ],
    };
  return { state, id: first.id };
};

const openDialog = async (over: Partial<Email> = {}) => {
  const { state, id } = withEmail(over);
  await renderPage(<ApprovalDetailsDialog approvalId={id} onClose={() => {}} />, {
    api: createFakeApi(state),
    org: true,
  });
  await settle(8);
  const dialog = document.querySelector(".ap-dialog") as HTMLElement | null;
  if (!dialog) throw new Error("no dialog");
  return dialog;
};

describe("the request's dialog", () => {
  test("the letter with its file as a tile, and a deadline that is ahead, never 'agora'", async () => {
    const dialog = await openDialog();
    expect(dialog.querySelector(".email-letter__subject")?.textContent).toBe(
      "Fatura 42 da Acme: Marketing Digital 2026",
    );
    // Its sender as a mailbox shows one, and the app's name is said beside the address, on no header of the card.
    expect(dialog.querySelector(".email-letter__sender")?.textContent).toBe(
      "Acme Financeirofinanceiro@acme.com · Resend",
    );
    expect(dialog.querySelector(".ap-review__act .ac-card__header")).toBeNull();
    expect(dialog.querySelector(".email-file")?.textContent).toMatch(/^Fatura_42\.pdfPDF · 9[13]\skB$/);
    expect(dialog.querySelector(".email-files__none")).toBeNull();
    expect(dialog.querySelector(".ac-facts")?.textContent).toContain("amanhã");
    expect(dialog.querySelector(".ac-facts")?.textContent).not.toContain("agora");
    // What it will do, why and how: one grid, for the sheet to set side by side by its room.
    const cols = dialog.querySelector(".ap-review__cols");
    expect(cols?.querySelector(":scope > .ap-review__act .email-letter") === null).toBe(false);
    // How it got there is one line, with no card and no track until it is opened.
    const path = cols?.querySelector(":scope > .ap-review__path") as HTMLElement;
    expect(path.children).toHaveLength(1);
    expect(path.textContent).toMatch(/^Como chegou aqui4 passos · 1 minVer a conversa em #eng$/);
  });

  test("its words speak of an attachment and none goes: said before anyone approves", async () => {
    const dialog = await openDialog({ files: [] });
    expect(dialog.querySelector(".email-file")).toBeNull();
    expect(dialog.querySelector(".email-files__none")?.textContent).toBe(
      "O texto fala em anexo, mas nenhum arquivo vai junto.",
    );
  });

  test("worst case: many files, long names, one with no name", async () => {
    const dialog = await openDialog({
      to: Array.from({ length: 9 }, (_, i) => `departamento.de.contas.a.pagar.${i}@filial-norte.example.com`),
      files: [
        { name: LONG, contentType: "application/pdf", bytes: 1_048_576, artifactId: "art-1" },
        { name: "foto.png", contentType: "image/png", bytes: 20_480, artifactId: null },
        { name: "", contentType: null, bytes: null, artifactId: null },
      ],
    });
    expect(Array.from(dialog.querySelectorAll(".email-file__name"), (n) => n.textContent)).toEqual([
      LONG,
      "foto.png",
      "Arquivo anexado",
    ]);
  });
});

test("the chat's card shows the files too: one kept in the Drive opens", async () => {
  const { state } = withEmail({
    files: [
      { name: "Fatura_42.pdf", contentType: "application/pdf", bytes: 93_184, artifactId: "art-1" },
      { name: "foto.png", contentType: "image/png", bytes: 20_480, artifactId: null },
    ],
  });
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(4);
  const card = screen().getByRole("group", { name: "Pedido de autorização" });
  const files = [...card.querySelectorAll(".rq__preview .email-file")];
  expect(files.map((el) => [el.tagName, el.querySelector(".email-file__name")?.textContent])).toEqual([
    ["BUTTON", "Fatura_42.pdf"],
    ["SPAN", "foto.png"],
  ]);
});

test("the dialog takes the window's sides and parts by its own room, clear of the notice island", () => {
  const css = readFileSync(join(import.meta.dir, "../src/pages/approvals.css"), "utf8");
  expect(css).toMatch(/\.ac-details\.ap-dialog \{\s*width: min\(1180px, calc\(100% - 48px\)\);/);
  expect(css).toMatch(/\.ap-review__body \{\s*container-type: inline-size;/);
  expect(css).toMatch(/@container \(min-width: 780px\) \{\s*\.ap-review__cols \{\s*grid-template-columns:/);
  expect(css).toMatch(/max-height: calc\(100dvh - 136px\)/);
});
