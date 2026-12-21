import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  ASK_PERSON_TOOL,
  BROWSER_SCOPE,
  createBrowserHandoffToolSource,
  createBrowserToolSource,
  createDesktopToolSource,
  createJobHandlers,
  createToolGateway,
  DESKTOP_ASK_PERSON_TOOL,
  DESKTOP_SCOPE,
  drainOutbox,
  finishHandoff,
  grantScopes,
  MachineRequestError,
  postPersonMessage,
  SANDBOX_SCOPE,
} from "../src";
import { fakeHub } from "./desktop-fixtures";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

async function screenTools(f: Fixture) {
  const { machineId } = await pairMachine(f, f.owner.id, f.org.id);
  await f.db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, f.agent.id));
  await grantScopes(f.db, f.org.id, f.agent.id, [
    { connectionId: null, scope: BROWSER_SCOPE },
    { connectionId: null, scope: DESKTOP_SCOPE },
    { connectionId: null, scope: SANDBOX_SCOPE },
  ]);
  const { hub, s, calls } = fakeHub({ machineId, orgId: f.org.id });
  s.status = {
    executors: { browser: { available: true }, desktop: { available: true }, desktopUse: { available: true } },
    access: { folders: [], tools: { commands: true, desktop: true, browser: true, claude: false, codex: false } },
  };
  const deps = { machines: { hub } };
  const tools = createToolGateway({
    sources: [createBrowserToolSource(deps), createDesktopToolSource(deps), createBrowserHandoffToolSource(deps)],
  });
  return { tools, s, calls };
}

// 69c6a57e24: a closed browser used to triple the number of model calls. Since f39b87236f
// every screen turn counts. Only a wholly successful last batch can start another run.
test("screen retries spend one turn per batch and only failures in the last batch block continuation", async () => {
  let batch: string[] = [];
  const f = await setup({
    reply: () => ({ chunks: [], toolUses: batch.map((name) => ({ name, input: {} })) }),
  });
  try {
    const { tools, calls, s } = await screenTools(f);
    const maxToolTurns = 2;
    const handlers = createJobHandlers({ ...f.jobDeps, tools, maxToolTurns, autoContinue: 1 });
    for (batch of [["browser_read"], ["desktop_read"], ["browser_read", "desktop_read"]]) {
      const failures = Array.from({ length: 1 << batch.length }, (_, mask) => batch.filter((_, i) => mask & (1 << i)));
      for (const initial of failures) {
        for (const retry of failures) {
          const before = f.provider.calls.length;
          const scenario = JSON.stringify({ batch, initial, retry });
          s.respond = (request) => {
            const failed = f.provider.calls.length === before + 1 ? initial : retry;
            if (request.op === "browser.act") {
              if (failed.includes("browser_read")) throw new MachineRequestError("browser_closed", "Browser closed");
              return { success: true, data: { snapshot: '- button "Save" [ref=e1]', url: "https://shop.example/" } };
            }
            if (request.op === "desktop.look" && failed.includes("desktop_read"))
              throw new MachineRequestError("desktop_unavailable", "Desktop stopped");
          };
          calls.length = 0;
          const asked = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev confira a tela" });
          await drainOutbox(f.db, handlers);

          const { stretchId, triggerMessageId, status, turns } = schema.agentRuns;
          const all = await f.db.select({ stretchId, triggerMessageId, status, turns }).from(schema.agentRuns);
          const first = all.find((r) => r.triggerMessageId === asked.id);
          if (!first) throw new Error("Missing screen run");
          const runs = all.filter((r) => r.stretchId === first.stretchId);
          const expectedRuns = retry.length ? 1 : 2;
          expect(
            runs.map((r) => [r.status, r.turns]),
            scenario,
          ).toEqual(Array(expectedRuns).fill(["done", maxToolTurns]));
          expect(f.provider.calls.length - before, scenario).toBe(maxToolTurns * expectedRuns);
          for (const name of batch) {
            const op = name === "browser_read" ? "browser.act" : "desktop.look";
            expect(
              calls.filter((c) => c.op === op),
              scenario,
            ).toHaveLength(maxToolTurns * expectedRuns);
          }
        }
      }
    }
  } finally {
    await f.close();
  }
}, 30_000);

// 69c6a57e24 also covered a step paused for a person. Resuming must not refund that model call.
test("a handoff at the cap still costs a turn after either answer", async () => {
  let name: string;
  const f = await setup({
    reply: () => ({ chunks: [], toolUses: [{ name, input: { instructions: "Sign in to Stripe" } }] }),
  });
  try {
    const { tools } = await screenTools(f);
    const handlers = createJobHandlers({ ...f.jobDeps, tools, maxToolTurns: 1, autoContinue: 0 });
    const { agentRuns, browserHandoffs } = schema;
    for (name of [ASK_PERSON_TOOL, DESKTOP_ASK_PERSON_TOOL]) {
      for (const result of ["done", "failed"] as const) {
        const before = f.provider.calls.length;
        const asked = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev abra o Stripe" });
        await drainOutbox(f.db, handlers);
        const run = () => f.db.select().from(agentRuns).where(eq(agentRuns.triggerMessageId, asked.id));
        const [waiting] = await run();
        expect(waiting).toMatchObject({ status: "waiting_input", turns: 1 });
        const [handoff] = await f.db
          .select()
          .from(browserHandoffs)
          .where(eq(browserHandoffs.runId, waiting?.id ?? ""));
        if (!handoff) throw new Error("Missing screen handoff");
        await finishHandoff(f, f.owner.id, f.org.id, handoff.id, { result });
        await drainOutbox(f.db, handlers);
        expect((await run())[0]).toMatchObject({ status: "done", turns: 1 });
        expect(f.provider.calls.length - before).toBe(1);
      }
    }
  } finally {
    await f.close();
  }
}, 30_000);
