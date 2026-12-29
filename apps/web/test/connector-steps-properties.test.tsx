import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { List } from "@dougbot/ui";
import { act, cleanup, fireEvent, renderHook, within } from "@testing-library/react";
import { RuleLevelRow, useRuleDraft } from "@/components/AccessLevels";
import { DatabaseConnectFlow, DatabaseIcon, DatabaseReconnectDialog, DatabaseRow } from "@/components/DatabaseConnect";
import { MailConnectFlow, MailReconnectDialog, MailRow } from "@/components/MailConnect";
import { ADA_ID, ATLAS_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(cleanup);
const click = (el: Element) => act(async () => fireEvent.click(el));
const ignore = () => {};
const imap = { address: "a@icloud.com", preset: "icloud", password: "" } as const;

test("when the first agent disappears, the remaining agent can still edit rules", async () => {
  for (const id of [ADA_ID, ATLAS_ID])
    for (const kind of ["mail", "database"]) {
      const api = createFakeApi(seedState());
      const agentIds = ["archived", id];
      const props = { onClose: ignore, onChange: ignore };
      await renderPage(
        kind === "mail" ? (
          <MailConnectFlow {...props} flow={{ step: 3, account: await api.mail.connectImap(ORG_ID, imap), agentIds }} />
        ) : (
          <DatabaseConnectFlow
            {...props}
            flow={{ step: 3, connection: await api.databases.connect(ORG_ID, {}), agentIds }}
          />
        ),
        { api, org: true },
      );
      await settle(5);
      expect(document.querySelector(".mail-rules-step__who b")?.textContent).toBe(id === ADA_ID ? "Ada" : "Atlas");
      cleanup();
    }
});

test("98757d1dea: another person's mailbox stops after levels regardless of retained grants", async () => {
  for (const level of ["read", "read_write"] as const)
    for (const ids of [[ADA_ID], [ATLAS_ID, ADA_ID]]) {
      const api = createFakeApi(seedState());
      const account = await api.mail.connectImap(ORG_ID, imap);
      account.ownerUserId = "other";
      account.address = "";
      account.agents = ids.map((agentId) => ({ agentId, level, canDelete: false }));
      const steps: number[] = [];
      await renderPage(
        <MailConnectFlow
          flow={{ step: 2, account }}
          onClose={() => steps.push(-1)}
          onChange={(f) => steps.push(f.step)}
        />,
        { api, org: true },
      );
      await settle(5);
      await click(screen().getByRole("button", { name: "Continuar" }));
      await settle(5);
      expect(steps).toEqual([-1]);
      cleanup();
    }
});

test("49f2cf6c76: the levels and back button stay locked during each pending save", async () => {
  for (const kind of ["mail", "database"]) {
    const api = createFakeApi(seedState());
    let release = ignore;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (kind === "mail") {
      const agent = api.mail.agent;
      api.mail.agent = async (...args) => {
        await pending;
        return agent(...args);
      };
    } else {
      const agent = api.databases.agent;
      api.databases.agent = async (...args) => {
        await pending;
        return agent(...args);
      };
    }
    const props = { onClose: ignore, onChange: ignore };
    await renderPage(
      kind === "mail" ? (
        <MailConnectFlow {...props} flow={{ step: 2, account: await api.mail.connectImap(ORG_ID, imap) }} />
      ) : (
        <DatabaseConnectFlow {...props} flow={{ step: 2, connection: await api.databases.connect(ORG_ID, {}) }} />
      ),
      { api, org: true },
    );
    await settle(5);
    const group = screen().getByRole("radiogroup", { name: "Nível de Ada" });
    await click(within(group).getByRole("radio", { name: "Ler" }));
    await settle(4);
    await click(screen().getByRole("button", { name: "Continuar" }));
    await settle(4);
    try {
      expect(group.closest("fieldset")?.disabled).toBe(true);
      for (const name of ["Voltar", "Continuar"])
        expect(screen().getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
    } finally {
      release();
      await settle(5);
    }
    expect(group.closest("fieldset")?.disabled).toBe(false);
    cleanup();
  }
});

test("0127335f2c: undo restores a target's own edits or leaves an untouched target out of the save", async () => {
  for (const edited of [true, false])
    for (const target of ["Atlas", "Ada"]) {
      const state = seedState();
      const api = createFakeApi(state);
      const connection = await api.databases.connect(ORG_ID, {});
      const agentIds = target === "Atlas" ? [ADA_ID, ATLAS_ID] : [ATLAS_ID, ADA_ID];
      await renderPage(
        <DatabaseConnectFlow flow={{ step: 3, connection, agentIds }} onChange={ignore} onClose={ignore} />,
        { api, org: true },
      );
      const tab = async (name: string) => {
        await click(screen().getByRole("radio", { name }));
        await settle(4);
      };
      await settle(5);
      if (edited) {
        await tab(target);
        await click(screen().getByLabelText("orders"));
        await tab(target === "Ada" ? "Atlas" : "Ada");
      }
      await click(screen().getByRole("radio", { name: "30 segundos" }));
      await click(screen().getByLabelText(target));
      await click(screen().getByRole("button", { name: "Copiar regras" }));
      const undo = screen().getByRole("button", { name: "Desfazer" });
      expect(undo.closest('[role="status"]')?.textContent).toContain(target);
      await click(undo);
      await click(screen().getByRole("button", { name: "Salvar regras" }));
      await settle(5);
      const writes = state.calls.filter((c) => c.method === "databases.setAgent");
      expect(writes.length).toBe(edited ? 2 : 1);
      const saved = await api.databases.agent(ORG_ID, target === "Atlas" ? ATLAS_ID : ADA_ID);
      expect(saved[0]?.policy.tables).toEqual(edited ? ["public.orders"] : []);
      expect(saved[0]?.policy.timeoutSeconds).toBe(15);
      cleanup();
    }
});

test("8648177780, 7061433732: Escape keeps edited connection fields until cleared, including a reconnect", async () => {
  for (const kind of ["mail", "database"] as const)
    for (const reconnect of [false, true]) {
      const api = createFakeApi(seedState());
      let closed = 0;
      const props = { onChange: ignore, onClose: () => closed++ };
      const node =
        kind === "mail" ? (
          reconnect ? (
            <MailReconnectDialog {...props} account={await api.mail.connectImap(ORG_ID, imap)} />
          ) : (
            <MailConnectFlow {...props} flow={{ step: 0, choice: "icloud" }} />
          )
        ) : reconnect ? (
          <DatabaseReconnectDialog {...props} connection={await api.databases.connect(ORG_ID, {})} />
        ) : (
          <DatabaseConnectFlow {...props} flow={{ step: 0 }} />
        );
      await renderPage(node, { api, org: true });
      await settle(5);
      const field = document.querySelector<HTMLInputElement>(
        kind === "database" && !reconnect ? "#db-url" : "input[type=password]",
      );
      if (!field) throw new Error("missing field");
      if (kind === "database") {
        expect(field.getAttribute("autocomplete")).toBe(reconnect ? "new-password" : "off");
        if (!reconnect) {
          expect(document.querySelector("#db-password")?.getAttribute("autocomplete")).toBe("new-password");
          expect(field.hasAttribute("data-1p-ignore")).toBe(true);
          expect(field.getAttribute("data-lpignore")).toBe("true");
        }
      }
      const change = async (value: string) => {
        await act(async () => fireEvent.change(field, { target: { value } }));
        await settle(2);
        await act(async () => fireEvent.keyDown(field, { key: "Escape" }));
        await settle(2);
      };
      await change("draft");
      expect(closed).toBe(0);
      expect(field.value).toBe("draft");
      await change("");
      expect(closed).toBe(1);
      cleanup();
    }
});

test("0901c68d19, 2af43d12a6, 0e5f266106, 3767d9f9ab, 29d72b8f18: account rows keep full details, at most five faces, one total and ordered actions", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  const base = state.agents[0];
  if (!base) throw Error("missing agent");
  const agents = Array.from({ length: 40 }, (_, i) => ({ ...base, id: String(i), name: `Agent ${i}` }));
  const account = await api.mail.connectImap(ORG_ID, imap);
  const connection = await api.databases.connect(ORG_ID, {});
  const seen: string[] = [];
  const cases = [];
  for (const status of ["active", "needs_reconnect", "pending"] as const)
    for (const admin of [true, false])
      for (const count of [0, 1, 5, 6, 40]) {
        const grants = agents
          .slice(0, count)
          .reverse()
          .map((a) => ({ agentId: a.id, level: "read" as const, canDelete: false }));
        if (grants[0]) grants.push(grants[0]);
        grants.push({ agentId: "gone", level: "read", canDelete: false });
        for (const kind of ["mail", "database"] as const) {
          const key = kind + status + admin + count;
          const name = "long".repeat(26) + key;
          const hit = (action: string) => () => seen.push(key + action);
          const controls = {
            admin,
            agents,
            onWho: hit("Quem usa"),
            onTools: hit("Ferramentas"),
            onReconnect: hit("Reconectar"),
            onDisconnect: hit("Desconectar"),
          };
          if (kind === "mail")
            cases.push({
              key,
              admin,
              count,
              status,
              detail: `${name}@icloud.com`,
              extra: "Endereços",
              node: (
                <MailRow
                  {...controls}
                  key={key}
                  account={{ ...account, address: `${name}@icloud.com`, status, agents: grants }}
                  onAddresses={hit("Endereços")}
                />
              ),
            });
          else if (status !== "pending")
            cases.push({
              key,
              admin,
              count,
              status,
              detail: `user@${name}/db`,
              extra: "Bancos",
              node: (
                <DatabaseRow
                  {...controls}
                  key={key}
                  connection={{
                    ...connection,
                    host: name,
                    username: "user",
                    database: "db",
                    wholeServer: false,
                    status,
                    agents: grants,
                  }}
                  onScope={hit("Bancos")}
                />
              ),
            });
        }
      }
  // These lists provide the inline-size containers that move controls below the name.
  await renderPage(<List className="connected-list">{cases.map((c) => c.node)}</List>, { api, org: true });
  const rows = document.querySelectorAll(".connected-row");
  expect(rows.length).toBe(cases.length);
  for (const [i, { key, admin, count, status, detail, extra }] of cases.entries()) {
    const row = rows.item(i);
    const button = row.querySelector("button");
    if (!button) throw Error(key);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.querySelector(".list-title")).not.toBeNull();
    expect(row.querySelectorAll(".connected-row__who .ac-avatar").length).toBe(Math.min(count, 5));
    expect(row.querySelector(".connected-row__who")?.textContent).toBe(
      count ? `${count} de 40 agentes` : "Nenhum agente ainda",
    );
    expect(row.querySelector(".ac-foldrow__fold")?.getAttribute("aria-hidden")).toBe("true");
    await click(button);
    expect(row.querySelector(".connected-row__text")?.textContent).toContain(`Conectado como ${detail} · `);
    const actions = admin ? ["Quem usa", "Ferramentas", extra, "Desconectar"] : [];
    if (admin && status === "needs_reconnect") actions.unshift("Reconectar");
    const buttons = [...row.querySelectorAll(".ac-acts > button")];
    expect(buttons.map((b) => b.textContent)).toEqual(actions);
    expect(row.querySelectorAll(".ac-acts > .ac-link--action").length).toBe(admin ? 4 : 0);
    for (const b of buttons) await click(b);
    expect(seen.splice(0)).toEqual(actions.map((action) => key + action));
  }
});

test("rule drafts are scoped to one saved version, even if a previous version returns", () => {
  for (const a of [0, 1, 5])
    for (const b of [a - 1, a + 1]) {
      let reads = 0;
      const make = (v: number) => ({
        v,
        other: 7,
        toJSON() {
          reads++;
          return [this.v, this.other];
        },
      });
      const { result, rerender, unmount } = renderHook((saved) => useRuleDraft(saved), { initialProps: make(a) });
      rerender(make(a));
      expect(reads).toBe(0);
      act(() => result.current.change({ v: b + 10 }));
      rerender(make(a));
      expect(result.current.dirty).toBe(true);
      expect(result.current.draft.other).toBe(7);
      act(() => result.current.setError("stale"));
      rerender(make(b));
      expect(result.current.draft.v).toBe(b);
      expect(result.current.error).toBeNull();
      rerender(make(a));
      expect(result.current.dirty).toBe(false);
      expect(result.current.draft.v).toBe(a);
      act(() => result.current.change({ v: b }));
      act(() => result.current.reset());
      expect(result.current.draft.v).toBe(a);
      expect(result.current.dirty).toBe(false);
      unmount();
    }
});

test("832a2c0819: rule toggles identify their own panels and keep unsaved fields mounted when folded", async () => {
  const api = createFakeApi(seedState());
  const rows = [];
  for (const value of ["none", "read", "write"] as const)
    for (const count of [0, 1, 5]) {
      const label = value + count;
      rows.push({
        label,
        value,
        node: (
          <RuleLevelRow
            key={label}
            name={label}
            icon={<DatabaseIcon />}
            label={label}
            count={count}
            value={value}
            levels={["none", "read", "write"]}
            editor={{ dirty: false, round: 0, error: null, reset: ignore }}
            pending={false}
          >
            <input defaultValue={label} />
          </RuleLevelRow>
        ),
      });
    }
  await renderPage(<ul className="level-list">{rows.map((r) => r.node)}</ul>, { api, org: true });
  const ids = new Set<string>();
  for (const { label, value } of rows) {
    const button = screen().queryByRole("button", { name: label });
    if (value === "none") {
      expect(button).toBeNull();
      continue;
    }
    const id = button?.getAttribute("aria-controls");
    if (!button || !id) throw Error(label);
    const panel = document.getElementById(id);
    const input = panel?.querySelector("input");
    if (!input) throw Error(id);
    expect(input.value).toBe(label);
    ids.add(id);
    for (const open of [true, false, true]) {
      await click(button);
      expect(button.getAttribute("aria-expanded")).toBe(String(open));
      expect(panel?.hidden).toBe(!open);
      expect(panel?.querySelector("input")).toBe(input);
    }
  }
  expect(ids.size).toBe(6);
});

test("a bulk level that is unavailable to an agent preserves the pending removal", async () => {
  for (const id of [ADA_ID, ATLAS_ID]) {
    const state = seedState();
    const api = createFakeApi(state);
    const account = await api.mail.connectImap(ORG_ID, imap);
    account.ownerUserId = "other";
    account.agents = [{ agentId: id, level: "read", canDelete: false }];
    await renderPage(<MailConnectFlow flow={{ step: 2, account }} onClose={ignore} onChange={ignore} />, {
      api,
      org: true,
    });
    await settle(5);
    const group = screen().getByRole("radiogroup", { name: id === ADA_ID ? "Nível de Ada" : "Nível de Atlas" });
    const remove = within(group).getByRole("radio", { name: "Sem acesso" });
    await click(remove);
    expect(remove.getAttribute("aria-checked")).toBe("true");
    const buttons = document.querySelectorAll(".cflow__all button");
    expect(buttons.length).toBe(3);
    await click(buttons.item(2));
    expect(remove.getAttribute("aria-checked")).toBe("true");
    await click(screen().getByRole("button", { name: "Liberar" }));
    await settle(5);
    const writes = state.calls.filter((c) => c.method === "mail.setAgent");
    expect(writes.map((c) => c.args.slice(0, 3))).toEqual([[ORG_ID, id, account.id]]);
    expect(writes[0]?.args[3]).toMatchObject({ level: "none" });
    cleanup();
  }
});

test("reconnect submits exactly one update for the chosen account with the provider's whitespace policy", async () => {
  for (const kind of ["mail", "database"])
    for (const value of ["  ", "  example  ", "abc"]) {
      const api = createFakeApi(seedState());
      const account = await api.mail.connectImap(ORG_ID, imap);
      const connection = await api.databases.connect(ORG_ID, {});
      const sent: unknown[] = [];
      api.mail.update = async (org, id, input) => {
        sent.push([org, id, input.password]);
        return account;
      };
      api.databases.update = async (org, id, input) => {
        sent.push([org, id, input.password]);
        return connection;
      };
      let closed = 0;
      const onClose = () => closed++;
      const mail = kind === "mail";
      await renderPage(
        mail ? (
          <MailReconnectDialog account={account} onClose={onClose} />
        ) : (
          <DatabaseReconnectDialog connection={connection} onClose={onClose} />
        ),
        { api, org: true },
      );
      await settle(3);
      const input = document.querySelector<HTMLInputElement>("input[type=password]");
      if (!input?.form) throw Error(kind);
      await act(async () => fireEvent.change(input, { target: { value } }));
      await act(async () => fireEvent.submit(input.form as HTMLFormElement));
      await settle(5);
      const expected = mail ? value.trim() : value;
      expect(sent).toEqual(expected ? [[ORG_ID, mail ? account.id : connection.id, expected]] : []);
      expect(closed).toBe(Number(!!expected));
      cleanup();
    }
});
