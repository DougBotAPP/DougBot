import { afterEach, describe, expect, test } from "bun:test";
import type { MachineRequest } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  createAgent,
  createBrowserToolSource,
  createChannel,
  createFakeJudge,
  executeToolForRun,
  grantScopes,
  type Judge,
  type MachineCaller,
  updateGuardrailPolicies,
} from "../src";
import { post } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { runContext } from "./mail-fixtures";

// The browser never comes back with nothing (docs/adr/0040-agent-browser.md, addendum of 2026-12-24): a part of the
// page that isn't there gives the page, and a browser that closed since opens the page this agent had here.

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as never;
});

const SHOP = "https://shop.example/orders";
const BLOG = "https://blog.example/posts?week=51";
/** The runner's words, as every version of it says them. */
const NOT_OPEN = "The browser isn't open: open a page first";

type Reply = { success: boolean; data: unknown; error?: string };

/**
 * The agent's browser as agent-browser 0.42.0 has it (measured on the real one): a number per element, the same one
 * while the page is, and none of them known after a read whose selector matched nothing, until the page is read again.
 */
function fakeBrowser(pages: Record<string, string[]>) {
  const state = { at: null as string | null, next: 1, refs: new Map<string, string>(), known: new Set<string>() };
  const commands: string[] = [];
  const act = (command: string, args: string[]): Reply => {
    commands.push([command, ...args].join(" "));
    if (command === "open") {
      const url = args[0] as string;
      if (!pages[url]) return { success: false, data: null, error: `net::ERR_NAME_NOT_RESOLVED at ${url}` };
      state.at = url;
      state.refs.clear();
      state.known.clear();
      return { success: true, data: { url } };
    }
    if (state.at === null) return { success: false, data: null, error: NOT_OPEN };
    if (command === "click") {
      const ref = String(args[0]).slice(1);
      return state.known.has(ref)
        ? { success: true, data: {} }
        : { success: false, data: null, error: `Unknown ref: ${ref}` };
    }
    if (command !== "snapshot") return { success: true, data: { result: true } };
    const part = args.includes("-s") ? args[args.indexOf("-s") + 1] : null;
    let lines = pages[state.at] as string[];
    if (part === "main") lines = lines.slice(1);
    else if (part) {
      state.known.clear();
      const error = part.includes("[[")
        ? `Invalid selector '${part}': SyntaxError: '${part}' is not a valid selector.`
        : `Selector '${part}' did not match any element`;
      return { success: false, data: null, error };
    }
    if (args.includes("-i")) lines = lines.filter((l) => /button|link|textbox/.test(l));
    const snapshot = lines
      .map((l) => {
        if (!/button|link|textbox/.test(l)) return l;
        const ref = state.refs.get(l) ?? `e${state.next++}`;
        state.refs.set(l, ref);
        state.known.add(ref);
        return `${l} [ref=${ref}]`;
      })
      .join("\n");
    return { success: true, data: { snapshot, origin: state.at, refs: {} } };
  };
  return {
    act,
    commands,
    close: () => {
      state.at = null;
      state.refs.clear();
      state.known.clear();
    },
    opened: () => commands.filter((c) => c.startsWith("open ")).map((c) => c.slice(5)),
  };
}

const ORDERS = [
  '- heading "Orders" [level=1]',
  '- StaticText "Order 41 is late"',
  '- button "Open order 41"',
  '- button "Export"',
];
const POSTS = ['- heading "Posts"', '- StaticText "Nine posts this week"', '- link "Plan next week"'];

async function setUp(options: { judge?: Judge } = {}) {
  const browser = fakeBrowser({ [SHOP]: ORDERS, [BLOG]: POSTS });
  const machine = { id: "" };
  const hub: MachineCaller = {
    async status(id) {
      if (id !== machine.id) return null;
      return {
        id,
        orgId: f.org.id,
        name: "Studio",
        online: true,
        execAllowed: true,
        os: "linux",
        protocol: 12,
        executors: { browser: { available: true, version: "0.42.0" } },
        paused: null,
        access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true } },
      };
    },
    async call(_id, request) {
      const r = request as MachineRequest;
      return (r.op === "browser.act" ? browser.act(r.command, r.args) : { success: true, data: {} }) as never;
    },
  };
  const source = createBrowserToolSource({
    machines: { hub },
    ...(options.judge ? { judge: options.judge } : {}),
    publicUrl: "http://localhost:3000",
  });
  f = await setup({ toolSources: [source] });
  const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Studio" });
  machine.id = paired.machineId;
  await f.db.update(schema.agents).set({ machineId: paired.machineId }).where(eq(schema.agents.id, f.agent.id));
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "browser:use" }]);
  const tools = f.tools as NonNullable<Fixture["tools"]>;
  const ctx = await runContext(f);
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const r = await tools.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
    if (r.type !== "result") throw new Error("expected a result");
    return r.output;
  };
  /** A browser answer of an earlier run of an agent, as the run's steps keep it. */
  const before = async (
    data: Record<string, unknown>,
    options: { minutesAgo?: number; channelId?: string; agentId?: string; input?: Record<string, unknown> } = {},
  ) => {
    const at = new Date(Date.now() - (options.minutesAgo ?? 300) * 60_000);
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: options.agentId ?? f.agent.id,
        channelId: options.channelId ?? f.general.id,
        // A routine's rounds: each in a thread of its own.
        threadRootId: Bun.randomUUIDv7(),
        triggerMessageId: Bun.randomUUIDv7(),
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: at,
      })
      .returning();
    const step = { orgId: f.org.id, runId: run?.id as string, createdAt: at };
    const toolUseId = `tu_${crypto.randomUUID()}`;
    await f.db.insert(schema.agentRunSteps).values([
      { ...step, seq: 1, kind: "tool_call", data: { name: "browser_open", toolUseId, input: options.input ?? {} } },
      {
        ...step,
        seq: 2,
        kind: "tool_result",
        data: { name: "browser_open", toolUseId, isError: data.code !== undefined, content: "…", data },
      },
    ]);
  };
  return { browser, call, before, ctx, machineId: paired.machineId };
}

describe("a part of the page that isn't there", () => {
  test("the same read gives the whole page, and its numbers work", async () => {
    const b = await setUp();
    b.browser.act("open", [SHOP]);
    const read = await b.call("browser_read", { selector: "#order-list" });
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('Nothing on this page matches the selector "#order-list"');
    expect(read.content).toContain("Order 41 is late");
    expect(read.content).toContain('button "Export" [ref=e2]');
    expect(read.data).toMatchObject({ url: SHOP, recovered: "selector" });
    expect(b.browser.act("click", ["@e2"])).toMatchObject({ success: true });
  });

  test("a page it had read already: only that nothing changed, and the numbers it holds work again", async () => {
    const b = await setUp();
    b.browser.act("open", [SHOP]);
    expect((await b.call("browser_read")).content).toContain('button "Export" [ref=e2]');
    const read = await b.call("browser_read", { selector: "#order-list" });
    expect(read.content).toContain('Nothing on this page matches the selector "#order-list"');
    expect(read.content).not.toContain("no longer work");
    expect(b.browser.act("click", ["@e2"])).toMatchObject({ success: true });
    // What the browser itself does with a part that isn't there: the reason a number died after such a read.
    b.browser.act("snapshot", ["-s", "#order-list"]);
    expect(b.browser.act("click", ["@e2"])).toMatchObject({ success: false });
  });

  test("words or a broken selector too; the controls alone stay the controls alone; a part that is there is the part", async () => {
    const b = await setUp();
    b.browser.act("open", [SHOP]);
    for (const selector of ["the list of orders", "div[["]) {
      const read = await b.call("browser_read", { selector, full: true });
      expect(read.isError).toBeFalsy();
      expect(read.content).toContain("Order 41 is late");
    }
    const controls = await b.call("browser_read", { selector: "#nope", interactive_only: true });
    expect(controls.content).toContain('button "Open order 41"');
    expect(controls.content).not.toContain("Order 41 is late");

    const main = await b.call("browser_read", { selector: "main" });
    expect(main.content).toContain("Order 41 is late");
    expect(main.content).not.toContain("Orders");
    expect(main.content).not.toContain("matches the selector");
    expect(main.data?.recovered).toBeUndefined();
  });

  test("what it was looking for is answered from the whole page", async () => {
    const asked: string[] = [];
    const judge = createFakeJudge((_kind, _question, state) => {
      asked.push(JSON.stringify(state));
      return undefined;
    });
    const b = await setUp({ judge });
    b.browser.act("open", [SHOP]);
    const read = await b.call("browser_read", { selector: "#late", find: "which order is late" });
    expect(read.isError).toBeFalsy();
    expect(asked.join("\n")).toContain("Order 41 is late");
  });
});

describe("a browser that closed since", () => {
  test("the page this agent had in this conversation is opened again and read, and it says so", async () => {
    const b = await setUp();
    await b.before({ url: BLOG }, { minutesAgo: 600 });
    await b.before({ url: SHOP }, { minutesAgo: 299 });
    const read = await b.call("browser_read");
    expect(read.isError).toBeFalsy();
    expect(b.browser.opened()).toEqual([SHOP]);
    expect(read.content).toContain("Order 41 is late");
    expect(read.content).toContain(`Your browser had closed, so ${SHOP}, the last page you had open here, was opened`);
    expect(read.content).toContain("typed");
    expect(read.data).toMatchObject({ url: SHOP, recovered: "reopened" });
    // It is a page like any other from here on.
    expect((await b.call("browser_read")).data?.recovered).toBeUndefined();
    expect(b.browser.opened()).toEqual([SHOP]);
  });

  test("with a part asked: the page opened again, and that part of it (or all of it, when it isn't there)", async () => {
    const b = await setUp();
    await b.before({ url: SHOP });
    const main = await b.call("browser_read", { selector: "main" });
    expect(main.content).toContain("Order 41 is late");
    expect(main.content).not.toContain('heading "Orders"');
    b.browser.close();
    const none = await b.call("browser_read", { selector: "#nope" });
    expect(none.isError).toBeFalsy();
    expect(none.content).toContain('heading "Orders"');
    expect(none.content).toContain("Your browser had closed");
    expect(none.content).toContain('matches the selector "#nope"');
  });

  test("only its own page, of this conversation, of the last day, that it reached: else it is told to open one", async () => {
    const b = await setUp();
    const other = await createChannel(f.db, f.owner.id, f.org.id, { name: "another-room" });
    const colleague = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Bruno", handle: "bruno" },
      { model: "claude-sonnet-5-5" },
    );
    await b.before({ url: BLOG }, { channelId: other.id });
    await b.before({ url: BLOG }, { agentId: colleague.id });
    await b.before({ url: BLOG }, { minutesAgo: 25 * 60 });
    await b.before({ url: BLOG, code: "outbound.private_text" });
    await b.before({ url: "about:blank" });
    await b.before({ url: BLOG, browserProfile: { id: crypto.randomUUID(), name: "Shared" } });
    await b.before({ url: BLOG }, { input: { url: BLOG, computer: "Office Mac" } });
    const read = await b.call("browser_read");
    expect(read.isError).toBe(true);
    expect(read.content).toContain("open a page first");
    expect(b.browser.opened()).toEqual([]);
  });

  test("a site the workspace blocked meanwhile isn't opened; one that no longer opens says so", async () => {
    const b = await setUp();
    await b.before({ url: "https://gone.example/" });
    const gone = await b.call("browser_read");
    expect(gone.isError).toBe(true);
    expect(gone.content).toContain("open a page first");
    expect(gone.content).toContain("https://gone.example/");
    expect(gone.content).toContain("ERR_NAME_NOT_RESOLVED");

    await b.before({ url: SHOP }, { minutesAgo: 5 });
    await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, {
      domains: { mode: "denylist", list: ["shop.example"] },
    });
    const blocked = await b.call("browser_read");
    expect(blocked.isError).toBe(true);
    expect(b.browser.opened()).not.toContain(SHOP);
  });

  test("a computer brain's session, a routine's next round: the page of the last round, from its own steps", async () => {
    const b = await setUp();
    const jobDeps = f.jobDeps;
    const round = async () => {
      const message = await post(f, "check the orders");
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: message.id,
          triggerMessageId: message.id,
          trigger: "mention",
          hop: 1,
          status: "running",
        })
        .returning();
      return (name: string, input: Record<string, unknown> = {}) =>
        executeToolForRun(
          jobDeps,
          { orgId: f.org.id, agentId: f.agent.id, runId: run?.id ?? "", machineId: b.machineId },
          { id: `tu_${crypto.randomUUID()}`, name, input },
        );
    };
    const first = await round();
    expect((await first("browser_open", { url: SHOP })).isError).toBeFalsy();
    b.browser.close();
    const second = await round();
    const read = await second("browser_read");
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain("Order 41 is late");
    expect(b.browser.opened()).toEqual([SHOP, SHOP]);
  });
});

test("asked for its tabs with nothing else, it lists them", async () => {
  const { call } = await setUp();
  await call("browser_open", { url: SHOP });
  const tabs = await call("browser_tabs");
  expect(tabs.isError).toBeFalsy();
  expect(tabs.content).toStartWith('About your call: It went as `action` "list".');
});
