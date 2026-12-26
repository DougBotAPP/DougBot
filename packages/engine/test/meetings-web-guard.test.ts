import { afterEach, describe, expect, test } from "bun:test";
import { userTopic } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  answerTabCall,
  asksForMeetingInBrowser,
  containsMeetingCallUrl,
  createBrowserHandoffToolSource,
  createBrowserToolSource,
  createPersonBrowserToolSource,
  createWebTaskToolSource,
  grantScopes,
  isMeetingCallUrl,
  type Judge,
  type MachineCaller,
  type MachineStatus,
  MEETING_BROWSER_REFUSED,
  setTabLink,
  type ToolDefinition,
} from "../src";
import {
  continuationVerdict,
  hasMeetingJoinStop,
  isMeetingBotFailureNotice,
  onlySafetyRefusals,
  SAFETY_TAG,
  triedCalls,
} from "../src/continuation";
import { WHATSAPP_PAGE_FIRST } from "../src/whatsapp/web-first";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { runContext } from "./mail-fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const stubTool = (name: string): ToolDefinition => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {}, additionalProperties: true },
  scope: "",
  execute: async () => ({ content: "ran" }),
});

describe("live meeting browser guard (doug-0126)", () => {
  test("matches live Google Meet, Microsoft Teams call, and Zoom call URLs without blocking non-call pages", () => {
    expect(isMeetingCallUrl("https://meet.google.com/abc-defg-hij")).toBe(true);
    expect(isMeetingCallUrl("https://meet.google.com/")).toBe(true);
    expect(isMeetingCallUrl("https://g.co/meet/standup")).toBe(true);
    expect(isMeetingCallUrl("https://teams.live.com/meet/9392232431496?p=Secret123")).toBe(true);
    expect(isMeetingCallUrl("https://teams.live.com/light-meetings/launch")).toBe(true);
    expect(isMeetingCallUrl("https://teams.microsoft.com/l/meetup-join/19%3ameeting_123456789/0")).toBe(true);
    expect(isMeetingCallUrl("https://teams.microsoft.com/meet/9392232431496")).toBe(true);
    expect(isMeetingCallUrl("https://us02web.zoom.us/j/1234567890")).toBe(true);
    expect(isMeetingCallUrl("https://zoom.us/wc/join/1234567890")).toBe(true);
    expect(isMeetingCallUrl("https://acme.zoom.us/my/founders")).toBe(true);

    // Non-meeting pages stay open.
    expect(isMeetingCallUrl("https://calendar.google.com/calendar/u/0/r")).toBe(false);
    expect(isMeetingCallUrl("https://teams.microsoft.com/v2/")).toBe(false);
    expect(isMeetingCallUrl("https://zoom.us/pricing")).toBe(false);
    expect(isMeetingCallUrl("https://developers.zoom.us/docs")).toBe(false);
    expect(isMeetingCallUrl("https://meet.google.com.evil.example/abc-defg-hij")).toBe(false);
    expect(isMeetingCallUrl("not a url")).toBe(false);

    // Free text detection catches full and bare meeting addresses.
    expect(containsMeetingCallUrl("Entre em meet.google.com/abc-defg-hij e ative legendas")).toBe(true);
    expect(containsMeetingCallUrl("Abra https://us02web.zoom.us/j/9988776655 para anotar")).toBe(true);
    expect(containsMeetingCallUrl("Veja os eventos de amanhã em calendar.google.com")).toBe(false);

    // Handoff instructions detection.
    expect(asksForMeetingInBrowser("Entre no Google Meet com sua conta para eu ler as legendas")).toBe(true);
    expect(asksForMeetingInBrowser("Clique em pedir para participar no Google Meet")).toBe(true);
    expect(asksForMeetingInBrowser("Entrar na reunião do Zoom e ativar legendas")).toBe(true);
    expect(asksForMeetingInBrowser("Join the Teams meeting as guest")).toBe(true);
    expect(asksForMeetingInBrowser("Faça login no Google Calendar para ver a agenda")).toBe(false);
    expect(asksForMeetingInBrowser("Sign in to Zoom billing to download the invoice")).toBe(false);
  });

  test("gateway refuses browser_open, browser_do, browser_tabs, web_task and person_browser_* for live meetings", async () => {
    const names = [
      "browser_open",
      "browser_do",
      "browser_tabs",
      "web_task",
      "person_browser_do",
      "person_browser_task",
      "person_browser_open_sessions",
      "person_browser_hand_over",
    ];
    f = await setup({ toolSources: [{ name: "browsers", tools: async () => names.map(stubTool) }] });
    const ctx = await runContext(f);
    const invoke = async (name: string, input: Record<string, unknown>) => {
      const res = await f.tools?.invoke(ctx, { toolUseId: `tu_${Math.random()}`, name, input });
      if (res?.type !== "result") throw new Error(`expected result, got ${res?.type}`);
      return res.output;
    };

    const refusedCases: Array<[string, Record<string, unknown>, string]> = [
      ["browser_open", { url: "https://meet.google.com/abc-defg-hij" }, "meeting_join"],
      ["browser_do", { steps: [{ do: "open", url: "https://teams.live.com/meet/9392232431496" }] }, "meeting_join"],
      ["browser_tabs", { action: "open", url: "https://meet.google.com/abc-defg-hij" }, "meeting_join"],
      ["web_task", { url: "https://meet.google.com/abc-defg-hij", task: "ativar legendas" }, "meeting_join"],
      ["web_task", { task: "entre em meet.google.com/abc-defg-hij e leia a call" }, "meeting_join"],
      ["browser_open", { url: "https://us02web.zoom.us/j/1234567890" }, "Gravar reunião"],
      ["person_browser_do", { steps: [{ do: "open", url: "https://meet.google.com/abc-defg-hij" }] }, "Gravar reunião"],
      ["person_browser_task", { task: "abra meet.google.com/abc-defg-hij e anote" }, "Gravar reunião"],
      [
        "person_browser_open_sessions",
        { sessions: [{ task: "entrar na sala", url: "https://meet.google.com/abc-defg-hij" }] },
        "Gravar reunião",
      ],
      ["person_browser_hand_over", { message: "Entre no Google Meet e clique em Continuar" }, "Gravar reunião"],
    ];

    for (const [toolName, input, expectedSnippet] of refusedCases) {
      const out = await invoke(toolName, input);
      expect(out.isError).toBe(true);
      expect(out.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });
      expect(out.content).toContain(expectedSnippet);
      expect(out.content).toContain(`/org/${f.org.id}/meetings`);
    }

    // Zoom refusal points to Gravar reunião and never suggests meeting_join.
    const zoom = await invoke("browser_open", { url: "https://us02web.zoom.us/j/1234567890" });
    expect(zoom.content).not.toContain("meeting_join");

    // Non-meeting URLs still run normally across both agent and person browser tools.
    expect((await invoke("browser_open", { url: "https://calendar.google.com/calendar/u/0/r" })).content).toBe("ran");
    expect(
      (await invoke("person_browser_do", { steps: [{ do: "open", url: "https://zoom.us/pricing" }] })).content,
    ).toBe("ran");
  });

  test("browser_do stops mid-plan and navigates back if clicking a Calendar link lands on Google Meet", async () => {
    f = await setup();
    const ctx = await runContext(f);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Seat" });
    await f.db.update(schema.agents).set({ machineId: paired.machineId }).where(eq(schema.agents.id, f.agent.id));
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "browser:use" }]);

    const commands: string[] = [];
    let currentUrl = "https://calendar.google.com/calendar/u/0/r";
    const snapshot = () =>
      currentUrl.includes("meet.google.com")
        ? { url: currentUrl, snapshot: '- button "Join now" [ref=e2]' }
        : { url: currentUrl, snapshot: '- link "Join with Google Meet" [ref=e1]' };

    const hub: MachineCaller = {
      async status(id): Promise<MachineStatus | null> {
        if (id !== paired.machineId) return null;
        return {
          id,
          orgId: f.org.id,
          name: "Seat",
          online: true,
          execAllowed: true,
          os: "linux",
          protocol: 45,
          executors: { browser: { available: true, version: "0.39.1" } },
          paused: null,
          access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true } },
        };
      },
      async call(_machineId, req) {
        const r = req as {
          op: string;
          command?: string;
          args?: string[];
          commands?: Array<{ command: string; args: string[] }>;
        };
        const act = (command: string, args: string[]) => {
          commands.push(`${command}:${args.join(" ")}`);
          if (command === "click" && args[0] === "@e1") currentUrl = "https://meet.google.com/abc-defg-hij";
          if (command === "back") currentUrl = "https://calendar.google.com/calendar/u/0/r";
          return { success: true, data: snapshot() };
        };
        if (r.op === "browser.act" && r.command) return act(r.command, r.args ?? []) as never;
        if (r.op === "browser.batch" && r.commands) {
          return { answers: r.commands.map((c) => act(c.command, c.args)) } as never;
        }
        return { success: true, data: {} } as never;
      },
    };

    const source = createBrowserToolSource({ machines: { hub }, meetingBot: true });
    const tools = await source.tools(ctx);
    const browserDo = tools.find((t) => t.name === "browser_do")!;
    const browserRead = tools.find((t) => t.name === "browser_read")!;

    // Multi-step plan: step 1 clicks Meet link on Calendar; step 2 tries to click "Join now" (@e2).
    const out = await browserDo.execute(
      {
        steps: [
          { do: "click", target: "e1" },
          { do: "click", target: "e2" },
        ],
      },
      ctx,
    );
    expect(out.isError).toBe(true);
    expect(out.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });
    // Step 2 ("Join now") MUST NEVER have executed, and browser navigated back off Meet!
    expect(commands.some((c) => c.startsWith("click:@e2"))).toBe(false);
    expect(commands.some((c) => c.startsWith("back:"))).toBe(true);
    expect(currentUrl).toBe("https://calendar.google.com/calendar/u/0/r");

    // If browser is somehow already parked on Meet, browser_read refuses and navigates back.
    currentUrl = "https://meet.google.com/xyz-abcd-efg";
    const readOut = await browserRead.execute({}, ctx);
    expect(readOut.isError).toBe(true);
    expect(readOut.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });
    expect(currentUrl).toBe("https://calendar.google.com/calendar/u/0/r");
  });

  test("web_task aborts when navigator plans opening a Meet URL inside the loop", async () => {
    f = await setup();
    const ctx = await runContext(f);
    const openedUrls: string[] = [];

    const source = createWebTaskToolSource({
      gateway: {
        navigatorReady: async () => true,
        stream: async () => ({
          text: JSON.stringify({ steps: [{ do: "open", url: "https://meet.google.com/abc-defg-hij" }] }),
          model: "test",
          provider: "test",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        }),
      } as never,
      judge: { name: "none", ask: async () => ({}) } as unknown as Judge,
      models: ["test/nav"],
      meetingBot: true,
      serverBrowser: {
        link: () => ({
          async act(cmd) {
            if (cmd.command === "open") openedUrls.push(cmd.args[0] ?? "");
            return { ok: true, data: { url: "https://calendar.google.com/", snapshot: "Calendar" } };
          },
          async batch(cmds) {
            for (const c of cmds) if (c.command === "open") openedUrls.push(c.args[0] ?? "");
            return cmds.map(() => ({ ok: true, data: { url: "https://calendar.google.com/", snapshot: "Calendar" } }));
          },
          async capture() {
            return null;
          },
        }),
      },
    });

    const out = await source.navigator.run(
      ctx,
      { task: "Check calendar and join the call", url: "https://calendar.google.com/", contact: null },
      {
        surface: () => ({
          observe: async () => ({
            url: "https://calendar.google.com/",
            title: "Calendar",
            lines: ["Calendar"],
            elements: [],
            at: Date.now(),
          }),
          perform: async (action) => {
            if (action.kind === "open") openedUrls.push(action.url);
            return {
              ok: true,
              observation: {
                url: "https://calendar.google.com/",
                title: "Calendar",
                lines: ["Calendar"],
                elements: [],
                at: Date.now(),
              },
            };
          },
        }),
        scope: "test",
        where: "test browser",
      },
    );

    expect(out.isError).toBe(true);
    expect(out.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });
    expect(openedUrls).not.toContain("https://meet.google.com/abc-defg-hij");
  });

  test("browser_ask_person refuses both Meet instructions and a browser parked on Google Meet", async () => {
    f = await setup();
    const ctx = await runContext(f);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Seat" });
    await f.db.update(schema.agents).set({ machineId: paired.machineId }).where(eq(schema.agents.id, f.agent.id));
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "browser:use" }]);

    const hub: MachineCaller = {
      async status(id): Promise<MachineStatus | null> {
        if (id !== paired.machineId) return null;
        return {
          id,
          orgId: f.org.id,
          name: "Seat",
          online: true,
          execAllowed: true,
          os: "linux",
          protocol: 45,
          executors: { browser: { available: true, version: "0.39.1" } },
          paused: null,
          access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true } },
        };
      },
      async call() {
        return { success: true, data: { url: "https://meet.google.com/abc-defg-hij" } } as never;
      },
    };

    const handoff = createBrowserHandoffToolSource({ machines: { hub }, meetingBot: true });
    const askPerson = (await handoff.tools(ctx)).find((t) => t.name === "browser_ask_person")!;

    const byText = await askPerson.execute(
      { instructions: "Entre na sala do Google Meet como convidado para eu anotar" },
      ctx,
    );
    expect(byText.isError).toBe(true);
    expect(byText.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });

    const byUrl = await askPerson.execute({ instructions: "Clique no botão verde na tela" }, ctx);
    expect(byUrl.isError).toBe(true);
    expect(byUrl.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });
  });

  test("person_browser_do and person_browser_hand_over refuse opening or clicking inside live meetings", async () => {
    f = await setup();
    const ctx = await runContext(f);
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "browser:use" }]);
    await setTabLink(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      link: { linkId: "meet-tab", allowed: true, mode: "auto" },
    });

    const acts: string[] = [];
    const off = f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (event) => {
      const e = event as unknown as {
        type: string;
        id: string;
        call?: { op: string; action?: { kind?: string } };
      };
      if (e.type !== "tab.call" || !e.call) return;
      if (e.call.op === "act") acts.push(e.call.action?.kind ?? "act");
      const look = {
        url: "https://meet.google.com/abc-defg-hij",
        title: "Meet",
        snapshot: '- button "Join now" [ref=e2]\n- textbox "Send a message" [ref=e3]',
      };
      void answerTabCall(
        { db: f.db, pubsub: f.pubsub },
        { orgId: f.org.id, userId: f.owner.id, id: e.id, reply: { ok: true, look } },
      );
    });
    try {
      const source = createPersonBrowserToolSource({ pubsub: f.pubsub, meetingBot: true });
      const tools = await source.tools(ctx);
      const personDo = tools.find((t) => t.name === "person_browser_do")!;
      const personRead = tools.find((t) => t.name === "person_browser_read")!;
      const personHandOver = tools.find((t) => t.name === "person_browser_hand_over")!;

      // 1. Direct open of a live meeting URL is refused before touching the tab.
      const openOut = await personDo.execute(
        { steps: [{ do: "open", url: "https://meet.google.com/abc-defg-hij" }] },
        ctx,
      );
      expect(openOut.isError).toBe(true);
      expect(openOut.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });

      // 2. Passive read on the person's own Meet tab succeeds, then clicking/typing on it is refused!
      const readOut = await personRead.execute({}, ctx);
      expect(readOut.isError).toBeUndefined();
      const clickOut = await personDo.execute({ steps: [{ do: "click", target: "e2" }] }, ctx);
      expect(clickOut.isError).toBe(true);
      expect(clickOut.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });
      expect(acts).toHaveLength(0);

      // 3. Hand-over asking to join Google Meet is refused.
      const handOut = await personHandOver.execute({ message: "Entre no Google Meet e ative legendas" }, ctx);
      expect(handOut.isError).toBe(true);
      expect(handOut.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });
    } finally {
      off();
    }
  });

  test("continuation controller treats meeting-browser refusals and bot failures as final (never untried)", async () => {
    const judgeReturningUntried: Judge = {
      name: "test-judge",
      async ask() {
        return { verdict: { choice: "untried", probabilities: { untried: 0.95, done: 0.05 } } };
      },
    };

    // Safety tag covers browser.meeting_bot_only and browser.whatsapp_page.
    expect(onlySafetyRefusals([`${SAFETY_TAG} browser_open(...) → failed: Nothing was opened`])).toBe(true);
    expect(MEETING_BROWSER_REFUSED).toBe("browser.meeting_bot_only");
    expect(WHATSAPP_PAGE_FIRST).toBe("browser.whatsapp_page");

    expect(
      isMeetingBotFailureNotice(
        'A sessão do bot na reunião "Alinhamento" (sessão s1) encerrou sem transcrição (failed: platform_changed).',
      ),
    ).toBe(true);
    expect(hasMeetingJoinStop(['meeting_join({"session_id":"s1"}) → failed: bot_blocked'])).toBe(true);
    expect(hasMeetingJoinStop(["meeting_join({}) → failed: Invalid input: missing url"])).toBe(false);

    // Even if the LLM judge returns "untried", continuationVerdict forces "done" on a bot failure notice!
    const v1 = await continuationVerdict(judgeReturningUntried, {
      orgId: "org-1",
      agentId: "agent-1",
      runId: "run-1",
      runKind: "conversation",
      request:
        'A sessão do bot na reunião "Reunião com Louie" (sessão s1) encerrou sem transcrição (failed: platform_changed).',
      reply:
        "O anotador automático saiu sem transcrição porque a tela do Meet não carregou como esperado. Você pode usar Gravar reunião no card.",
      means: ["browser", "terminal"],
      tried: [],
    });
    expect(v1).toBe("done");

    // And forces "done" when meeting_join failed or browser_open hit MEETING_BROWSER_REFUSED.
    const v2 = await continuationVerdict(judgeReturningUntried, {
      orgId: "org-1",
      agentId: "agent-1",
      runId: "run-2",
      runKind: "conversation",
      request: "entra dnv",
      reply: "O Google Meet bloqueou o bot; use Gravar reunião no card.",
      means: ["browser", "terminal"],
      tried: [
        'meeting_join({"session_id":"s1"}) → failed: bot_blocked',
        `${SAFETY_TAG} browser_open("https://meet.google.com/abc-defg-hij") → failed: Nothing was opened`,
      ],
    });
    expect(v2).toBe("done");
  });

  test("end-to-end DB steps: gateway refusal -> audit log -> triedCalls -> continuationVerdict stays done", async () => {
    f = await setup({ toolSources: [{ name: "browsers", tools: async () => [stubTool("browser_open")] }] });
    const ctx = await runContext(f);

    const invoked = await f.tools?.invoke(ctx, {
      toolUseId: "tu_e2e_meet",
      name: "browser_open",
      input: { url: "https://meet.google.com/abc-defg-hij" },
    });
    expect(invoked?.type).toBe("result");
    if (invoked?.type !== "result") throw new Error("expected result");
    expect(invoked.output.isError).toBe(true);
    expect(invoked.output.data).toMatchObject({ code: MEETING_BROWSER_REFUSED });

    // Read back REAL agent_run_steps persisted by ToolGateway via triedCalls()!
    const tried = await triedCalls(f.db, { id: ctx.runId, orgId: f.org.id });
    expect(tried).toHaveLength(1);
    expect(tried[0]).toStartWith(SAFETY_TAG);
    expect(tried[0]).toContain("live video meetings");
    expect(onlySafetyRefusals(tried)).toBe(true);
    expect(hasMeetingJoinStop(tried)).toBe(true);

    // Even with a judge demanding untried escalation, the real DB steps lock verdict to "done".
    const judgeReturningUntried: Judge = {
      name: "test-judge",
      async ask() {
        return { verdict: { choice: "untried", probabilities: { untried: 0.99, done: 0.01 } } };
      },
    };
    const verdict = await continuationVerdict(judgeReturningUntried, {
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: ctx.runId,
      runKind: "conversation",
      request: "entra nessa reunião do Meet",
      reply: "Não posso entrar pelo navegador; use o anotador ou o botão Gravar reunião.",
      means: ["browser", "terminal"],
      tried,
    });
    expect(verdict).toBe("done");

    // Audit log recorded the refused call.
    const audits = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, f.org.id));
    expect(audits.some((a) => a.outcome === "refused" && a.targetId === "browser_open")).toBe(true);
  });
});
