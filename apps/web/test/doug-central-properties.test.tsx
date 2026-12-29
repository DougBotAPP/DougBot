import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { BETA_ID, dougDecision, dougWorkspace, GAMA_ID, withDougCentral } from "./fake-doug-central";
import { renderApp, screen, settle } from "./render";

afterEach(cleanup);

const click = (node: Element) => act(async () => fireEvent.click(node));
async function openCentral() {
  const state = seedState();
  const api = createFakeApi(state);
  const decisions = [ORG_ID, BETA_ID, GAMA_ID].map((orgId, i) =>
    dougDecision({ orgId, targetId: String(i), title: `Task ${i}` }),
  );
  const fake = withDougCentral(api, state, { decisions });
  const { services } = await renderApp("/central", { api });
  await waitFor(() => expect(document.querySelector(".dgc-hero")).toBeTruthy());
  const update = async (patch: Partial<typeof fake.overview>) => {
    fake.overview = { ...fake.overview, ...patch };
    await act(async () => {
      services.queryClient.setQueriesData({ queryKey: ["doug-central", "overview"] }, fake.overview);
    });
    await settle(4);
  };
  return { fake, decisions, update };
}

test("refreshing a batch with a single or no eligible decision never strands the queue", async () => {
  for (const remaining of [1, 0, 2]) {
    const { decisions, update } = await openCentral();
    await click(screen().getByRole("button", { name: "Selecionar" }));
    const rows = within(document.querySelector(".dgc-queue") as HTMLElement).getAllByRole("button");
    for (const row of rows) await click(row);
    await update({
      decisions: decisions
        .slice(0, Math.max(remaining, 1))
        .map((d, i) => (i === 0 && remaining !== 1 ? { ...d, actions: [] } : d)),
    });
    if (remaining === 2) {
      expect(document.querySelectorAll('.dgc-queue [aria-pressed="true"]')).toHaveLength(1);
      await update({ decisions });
      expect(document.querySelectorAll('.dgc-queue [aria-pressed="true"]')).toHaveLength(1);
    }
    const cancel = screen().queryByRole("button", { name: "Cancelar" });
    if (cancel) await click(cancel);
    expect(document.querySelector(".dgc-hero")?.textContent ?? "").toContain("Task 0");
    cleanup();
  }
});

test("a removed or unavailable recipient stays unchecked across a refresh and is never silently dispatched", async () => {
  for (const reason of ["missing", "cannot talk", "unavailable"]) {
    const { fake, update } = await openCentral();
    const previous = fake.overview.workspaces;
    fake.route = { mode: "several", orgIds: [BETA_ID, ORG_ID], candidates: [] };
    const box = screen().getByRole("textbox", { name: "Mensagem para os Dougs" });
    await act(async () => fireEvent.change(box, { target: { value: "Hello" } }));
    await click(screen().getByRole("button", { name: "Enviar" }));
    const dialog = within(await waitFor(() => screen().getByRole("dialog")));
    await update({
      workspaces: previous
        .filter((w) => reason !== "missing" || w.orgId !== BETA_ID)
        .map((w) =>
          w.orgId !== BETA_ID
            ? w
            : reason === "cannot talk"
              ? { ...w, canTalk: false }
              : { ...w, state: "unavailable" },
        ),
    });
    expect(dialog.getAllByRole("checkbox").filter((c) => c.getAttribute("aria-checked") === "true")).toHaveLength(1);
    await update({ workspaces: previous.toReversed() });
    expect(dialog.getAllByRole("checkbox").map((c) => c.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "true",
    ]);
    expect(fake.calls.some((c) => c.method === "dispatch")).toBe(false);
    await click(dialog.getByRole("button", { name: /Enviar para 1/ }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "dispatch").map((c) => c.args[0])).toEqual([
      { body: "Hello", orgIds: [ORG_ID], clientId: expect.any(String) },
    ]);
    cleanup();
  }
});

test("late routing never preselects new, closed or duplicate recipients", async () => {
  for (const added of [GAMA_ID, BETA_ID]) {
    const { fake, update } = await openCentral();
    const previous = fake.overview.workspaces;
    const removed = added === GAMA_ID ? BETA_ID : GAMA_ID;
    await update({ workspaces: previous.filter((w) => w.orgId !== added) });
    const route = Promise.withResolvers<typeof fake.route>();
    const started = Promise.withResolvers<void>();
    fake.api.route = async () => {
      started.resolve();
      return route.promise;
    };
    const box = screen().getByRole("textbox", { name: "Mensagem para os Dougs" });
    await act(async () => fireEvent.change(box, { target: { value: "Hello" } }));
    await click(screen().getByRole("button", { name: "Enviar" }));
    await started.promise;
    await update({ workspaces: previous.filter((w) => w.orgId !== removed) });
    route.resolve({ mode: "several", orgIds: [added, removed, ORG_ID, ORG_ID], candidates: [] });
    const dialog = within(await waitFor(() => screen().getByRole("dialog")));
    expect(dialog.getAllByRole("checkbox").map((c) => c.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(dialog.queryByRole("button", { name: /Enviar para 1/ })).toBeTruthy();
    await click(dialog.getByRole("button", { name: /Enviar para 1/ }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "dispatch").map((c) => c.args[0])).toEqual([
      { body: "Hello", orgIds: [ORG_ID], clientId: expect.any(String) },
    ]);
    cleanup();
  }
});

test("an open delegation never submits a stale or oversized batch, even after eligibility returns", async () => {
  for (const reason of ["removed", "revoked", "too many", "long instruction"]) {
    const { fake, decisions, update } = await openCentral();
    if (reason === "too many")
      await update({
        decisions: Array.from({ length: 51 }, (_, i) =>
          dougDecision({ orgId: ORG_ID, targetId: String(i), title: String(i) }),
        ),
      });
    await click(screen().getByRole("button", { name: "Selecionar" }));
    await click(screen().getByRole("button", { name: "Selecionar todas" }));
    await click(screen().getByRole("button", { name: "Delegar aos Dougs" }));
    const dialog = await waitFor(() => screen().getByRole("dialog", { name: "Delegar ao Doug" }));
    const submit = within(dialog).getByRole("button", { name: "Delegar" }) as HTMLButtonElement;
    if (reason === "long instruction") {
      const field = within(dialog).getByRole("textbox");
      for (const size of [2000, 2001]) {
        await act(async () => fireEvent.change(field, { target: { value: "x".repeat(size) } }));
        expect(submit.disabled).toBe(size > 2000);
      }
    } else if (reason !== "too many") {
      await update({
        decisions: reason === "removed" ? decisions.slice(1) : decisions.map((d, i) => (i ? d : { ...d, actions: [] })),
      });
      expect(submit.disabled).toBe(true);
      await update({ decisions });
    }
    expect(submit.disabled).toBe(true);
    expect(within(dialog).getByRole("alert").textContent).toBeTruthy();
    await act(async () => fireEvent.submit(submit.form as HTMLFormElement));
    await settle();
    expect(fake.calls.some((c) => c.method === "delegate")).toBe(false);
    cleanup();
  }
});

test("confirmation enforces 0/20/21 recipients at submit and retries the same message only", async () => {
  for (const n of [0, 20, 21]) {
    const { fake, update } = await openCentral();
    const workspaces = Array.from({ length: 21 }, (_, i) =>
      dougWorkspace({ orgId: `workspace-${i}`, name: `Workspace ${i}` }),
    );
    await update({ workspaces });
    const orgIds = workspaces.slice(0, n).map((w) => w.orgId);
    fake.route = { mode: n ? "several" : "none", orgIds, candidates: [] };
    const sent: Parameters<typeof fake.api.dispatch>[0][] = [];
    fake.api.dispatch = async (input) => {
      sent.push(input);
      if (sent.length === 1) throw new Error("offline");
      return input.orgIds.map((id) => fake.sendResult(id));
    };
    const box = screen().getByRole("textbox", { name: "Mensagem para os Dougs" }) as HTMLTextAreaElement;
    await act(async () => fireEvent.change(box, { target: { value: "  Hello  " } }));
    await click(screen().getByRole("button", { name: "Enviar" }));
    const dialog = await waitFor(() => screen().getByRole("dialog"));
    const submit = dialog.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(n !== 20);
    await act(async () => fireEvent.submit(submit.form as HTMLFormElement));
    await settle(5);
    if (n === 20) {
      expect(sent).toEqual([{ body: "Hello", orgIds, clientId: expect.any(String) }]);
      await click(submit);
      await settle(5);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0] as (typeof sent)[number]);
      expect(box.value).toBe("");
    } else expect(sent).toHaveLength(0);
    cleanup();
  }
});
