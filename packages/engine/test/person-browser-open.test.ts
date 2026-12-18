import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  BROWSER_OPEN_EXPIRED_JOB,
  createPersonBrowserToolSource,
  declineBrowserOpen,
  drainOutbox,
  expireBrowserOpen,
  grantScopes,
  openableUrl,
  postPersonMessage,
  runTabLinkId,
  setTabLink,
  settleBrowserOpen,
  type ToolSource,
  toolKind,
} from "../src";
import { currentWaits } from "../src/waits";
import { addMember, type Fixture, setup } from "./fixtures";

// "Open it in my browser" (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18): with no DougBot panel open, an
// agent asks with a one-tap card; the panel the tap opens settles it and the same run goes on in that tab.

let f: Fixture;
let source: ToolSource | null = null;
const lazy: ToolSource = { name: "person_browser", tools: async (ctx) => (source ? source.tools(ctx) : []) };
/** The tools each model call was given, by call. */
let offered: string[][] = [];

const lastText = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content);

const reply = (req: ModelRequest) => {
  offered.push((req.tools ?? []).map((t) => t.name));
  const last = lastText(req);
  if (last.includes("The person opened")) return { chunks: ["Abri, seguindo aí."] };
  if (last.includes("chose not to open")) return { chunks: ["Tudo bem, faço de outro jeito."] };
  if (last.includes("within half an hour")) return { chunks: ["O cartão continua aqui."] };
  if (last.includes("tool_result")) return { chunks: ["ok"] };
  if (last.includes("meu navegador"))
    return {
      chunks: [],
      toolUses: [
        {
          name: "person_browser_open",
          input: { url: "https://loja.example.com/pedidos", why: "O site bloqueia o meu navegador: abro no seu?" },
        },
      ],
    };
  return { chunks: ["ok"] };
};

beforeEach(async () => {
  offered = [];
  f = await setup({ reply: reply as never, toolSources: [lazy] });
  source = createPersonBrowserToolSource({ pubsub: f.pubsub });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "browser:use" }]);
});
afterEach(async () => {
  source = null;
  await f.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub });

async function runOf(body: string, as = f.owner.id) {
  const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, as, f.org.id, f.general.id, { body });
  await drainOutbox(f.db, f.handlers);
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
  if (!run) throw new Error("no run");
  return run;
}

const runNow = async (id: string) => {
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
  if (!run) throw new Error("no run");
  return run;
};

const cardOf = async () => {
  const rows = await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, f.general.id));
  const m = rows.find((r) => (r.meta.actionCard as { kind?: string } | undefined)?.kind === "open_in_browser");
  return m?.meta.actionCard as
    | { kind: string; forUserId: string; params: { why: string; request: Record<string, unknown> } }
    | undefined;
};

const requestId = async () => {
  const id = (await cardOf())?.params.request.id;
  if (typeof id !== "string") throw new Error("no request");
  return id;
};

const agentReplies = async () =>
  (await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, f.general.id)))
    .filter((m) => m.authorType === "agent" && !m.meta.notice && !m.meta.actionCard)
    .map((m) => m.body);

describe("person_browser_open", () => {
  test("a person's own request's: a routine's run is refused, and its own card is the question", () => {
    expect(toolKind({ name: "person_browser_open", scope: "browser:use" } as never)).toEqual({ kind: "elsewhere" });
  });

  test("offered only while no panel of the person's is open; with one open, the panel's tools instead", async () => {
    const run = await runOf("@dev oi");
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: run.channelId,
      threadRootId: run.threadRootId,
      triggerMessageId: run.triggerMessageId,
    } as never;
    const tools = createPersonBrowserToolSource({ pubsub: f.pubsub });
    expect((await tools.tools(ctx)).map((t) => t.name)).toEqual(["person_browser_open"]);
    await setTabLink(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      link: { linkId: "l1", allowed: true, mode: "auto" },
    });
    const names = (await tools.tools(ctx)).map((t) => t.name);
    expect(names).not.toContain("person_browser_open");
    expect(names).toContain("person_browser_do");
  });

  test("the card parks the run; the panel the tap opened settles it and the same run goes on in that tab", async () => {
    const run = await runOf("@dev abre esse site no meu navegador");
    expect(run.status).toBe("waiting_input");
    expect(offered[0]).toContain("person_browser_open");
    expect(await cardOf()).toMatchObject({
      kind: "open_in_browser",
      forUserId: f.owner.id,
      params: {
        why: "O site bloqueia o meu navegador: abro no seu?",
        request: { runId: run.id, url: "https://loja.example.com/pedidos", host: "loja.example.com", state: "waiting" },
      },
    });
    expect((await currentWaits(f.db, await runNow(run.id))).map((w) => w.kind)).toEqual(["person_browser"]);
    const id = await requestId();
    const [job] = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, BROWSER_OPEN_EXPIRED_JOB));
    expect(job?.payload).toEqual({ requestId: id });

    // The panel opened by the tap beats with the request's id.
    await setTabLink(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      link: { linkId: "p-new", allowed: true, mode: "auto" },
    });
    expect(
      await settleBrowserOpen(deps(), { orgId: f.org.id, userId: f.owner.id, requestId: id, linkId: "p-new" }),
    ).toBe(true);
    // A second beat with the same id changes nothing.
    expect(
      await settleBrowserOpen(deps(), { orgId: f.org.id, userId: f.owner.id, requestId: id, linkId: "p-new" }),
    ).toBe(false);
    expect((await cardOf())?.params.request).toMatchObject({ state: "opened" });
    expect(await runTabLinkId(f.db, f.org.id, run.id)).toBe("p-new");
    await drainOutbox(f.db, f.handlers);
    expect((await runNow(run.id)).status).toBe("done");
    expect(await agentReplies()).toContain("Abri, seguindo aí.");
    // Going on, the run holds the person's tab: the panel's tools, not the card's.
    const last = offered.at(-1) ?? [];
    expect(last).toContain("person_browser_do");
    expect(last).not.toContain("person_browser_open");
  });

  test("only the person it was asked of settles or declines it", async () => {
    const other = await addMember(f.db, f.org.id, "member", "outra");
    await runOf("@dev abre no meu navegador");
    const id = await requestId();
    expect(await settleBrowserOpen(deps(), { orgId: f.org.id, userId: other.id, requestId: id, linkId: "x" })).toBe(
      false,
    );
    await expect(declineBrowserOpen(deps(), { orgId: f.org.id, userId: other.id, requestId: id })).rejects.toThrow();
    expect((await cardOf())?.params.request).toMatchObject({ state: "waiting" });
  });

  test("Agora não: the wait ends and the agent goes on another way", async () => {
    const run = await runOf("@dev abre no meu navegador");
    const id = await requestId();
    const card = await declineBrowserOpen(deps(), { orgId: f.org.id, userId: f.owner.id, requestId: id });
    expect(card).toMatchObject({ id, state: "declined" });
    await expect(declineBrowserOpen(deps(), { orgId: f.org.id, userId: f.owner.id, requestId: id })).rejects.toThrow();
    await drainOutbox(f.db, f.handlers);
    expect((await runNow(run.id)).status).toBe("done");
    expect(await agentReplies()).toContain("Tudo bem, faço de outro jeito.");
  });

  test("half an hour with no tap ends the wait; a tap after it still opens and tells the agent", async () => {
    const run = await runOf("@dev abre no meu navegador");
    const id = await requestId();
    expect(await expireBrowserOpen(deps(), id)).toBe(true);
    expect(await expireBrowserOpen(deps(), id)).toBe(false);
    expect((await cardOf())?.params.request).toMatchObject({ state: "expired" });
    await drainOutbox(f.db, f.handlers);
    expect((await runNow(run.id)).status).toBe("done");
    expect(await agentReplies()).toContain("O cartão continua aqui.");
    await setTabLink(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      link: { linkId: "late", allowed: true, mode: "auto" },
    });
    expect(
      await settleBrowserOpen(deps(), { orgId: f.org.id, userId: f.owner.id, requestId: id, linkId: "late" }),
    ).toBe(true);
    expect((await cardOf())?.params.request).toMatchObject({ state: "opened" });
  });

  test("an address the person's browser may open: http or https, no credentials", () => {
    expect(openableUrl("loja.example.com/x")?.href).toBe("https://loja.example.com/x");
    expect(openableUrl("http://a.example/b")?.href).toBe("http://a.example/b");
    expect(openableUrl("javascript:alert(1)")).toBeNull();
    expect(openableUrl("file:///etc/passwd")).toBeNull();
    expect(openableUrl("https://u:p@a.example/")).toBeNull();
    expect(openableUrl("")).toBeNull();
  });
});
