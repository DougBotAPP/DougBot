import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

/** The agent as a CLI session (docs/adr/doug-0068-agent-as-cli-session.md §1): off by default, set by who manages it. */

let t: TestServer;
afterEach(() => t.close());

test("the CLI session switch: off by default, turned on and off by who manages the agent, audited", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const bia = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const org = `/api/app/organizations/${orgId}`;
  const agent = (await (await owner(`${org}/agents`, { json: { name: "Ada", handle: "ada" } })).json()) as {
    id: string;
  };
  const at = `${org}/agents/${agent.id}/cli-session`;

  expect(await (await owner(at)).json()).toEqual({ on: false, access: "full" });
  expect((await bia(at, { method: "PUT", json: { on: true } })).status).toBe(403);
  const on = await owner(at, { method: "PUT", json: { on: true } });
  expect(on.status).toBe(200);
  expect(await on.json()).toEqual({ on: true, access: "full" });
  expect(await (await owner(at)).json()).toEqual({ on: true, access: "full" });
  expect((await owner(at, { method: "PUT", json: { on: "yes" } })).status).toBe(400);
  // Its access (docs/adr/doug-0068-agent-as-cli-session.md §10).
  expect(await (await owner(at, { method: "PUT", json: { access: "ask" } })).json()).toEqual({
    on: true,
    access: "ask",
  });
  expect((await owner(at, { method: "PUT", json: { access: "root" } })).status).toBe(400);

  const audit = (await (await owner(`${org}/audit`)).json()) as { rows: { action: string }[] };
  expect(audit.rows.filter((e) => e.action === "agent.cli_session_changed")).toHaveLength(2);

  expect(await (await owner(at, { method: "PUT", json: { on: false } })).json()).toEqual({ on: false, access: "ask" });
});

test("cleanup over the API: dry runs by default, only for who manages agents; the workspace's default for new agents", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const bia = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const org = `/api/app/organizations/${orgId}`;
  const agent = (await (await owner(`${org}/agents`, { json: { name: "Ada", handle: "ada" } })).json()) as {
    id: string;
  };
  const review = await owner(`${org}/agents/${agent.id}/memory-review`, { method: "POST", json: {} });
  expect(review.status).toBe(200);
  expect(await review.json()).toMatchObject({ reviewed: 0, applied: false });
  expect((await bia(`${org}/agents/${agent.id}/memory-review`, { method: "POST", json: {} })).status).toBe(403);
  const dups = await owner(`${org}/routines/duplicates`, { method: "POST", json: {} });
  expect(await dups.json()).toEqual({ groups: [], applied: false });

  // The server's flag is off in tests: new agents stay off whatever the workspace says.
  expect(await (await owner(`${org}/cli-session-default`)).json()).toEqual({
    server: false,
    workspace: null,
    newAgents: false,
  });
  const set = await owner(`${org}/cli-session-default`, { method: "PUT", json: { workspace: false } });
  expect(await set.json()).toMatchObject({ workspace: false, newAgents: false });
  expect((await bia(`${org}/cli-session-default`, { method: "PUT", json: { workspace: null } })).status).toBe(403);
});
