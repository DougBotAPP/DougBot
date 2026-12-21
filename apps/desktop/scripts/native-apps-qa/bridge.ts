import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { AGENT_DESKTOP_VERSION, PERSON_APPS_PROTOCOL } from "@dougbot/adapters/machine-protocol";
import { eq, queryTotals, schema } from "../../../../packages/db/src";
import {
  createFakeJudge,
  createPersonAppsToolSource,
  createToolGateway,
  DESKTOP_SCOPE,
  decideApproval,
  drainOutbox,
  ensureRightHand,
  getApproval,
  grantScopes,
  openPersonAgentDm,
  ROUTER_QUIET_MS,
  rightHandId,
  SANDBOX_SCOPE,
  seatOf,
} from "../../../../packages/engine/src";
import { createAppGuide } from "../../../../packages/engine/src/desktop/app-guide";
import { fakeHub } from "../../../../packages/engine/test/desktop-fixtures";
import { setup } from "../../../../packages/engine/test/fixtures";
import { pairMachine } from "../../../../packages/engine/test/machine-fixtures";
import { runContext } from "../../../../packages/engine/test/mail-fixtures";
import { AppControl } from "../../../server/runner/apps";
import { PointerPointReview } from "../../electron/main/pointer-point";
import { eventTime, fixtureCommand, latency, type Marker, receipt, verifyMarker } from "./run";
import { voiceBridge } from "./voice";

async function bridge(binary: string, rounds: number, click: boolean, voice: boolean) {
  const home = process.cwd();
  assert(basename(home).startsWith("native-apps-qa-"));
  const linux = process.platform === "linux";
  if (linux) {
    assert(process.env.HOME === home && process.env.TMPDIR === home && !process.env.WAYLAND_DISPLAY);
    assert(process.env.DBUS_SESSION_BUS_ADDRESS?.startsWith("unix:path=/tmp/dbus-") && !process.env.AT_SPI_BUS_ADDRESS);
  }
  assert(!process.env.TEST_DATABASE_URL);
  const command = fixtureCommand();
  const version = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 2000 }).trim();
  assert.equal(version, `agent-desktop ${AGENT_DESKTOP_VERSION}`);
  if (!command) {
    console.log(
      JSON.stringify({
        platform: process.platform,
        version,
        rounds,
        voice,
        click,
        passed: 0,
        skipped: "AX permission",
      }),
    );
    console.log("::warning::Skipped external desktop approval QA because Accessibility is disabled.");
    return;
  }
  const markers: (Marker | undefined)[] = [];
  const eventFile = receipt + (click ? ".clicked_at" : ".entered_at");
  const control = new AppControl({
    home,
    command: [binary],
    log: console.error,
    onPointed: (target) => markers.push(target),
  });
  const judge = createFakeJudge();
  let machine: ReturnType<typeof fakeHub>;
  const source = createPersonAppsToolSource({
    enabled: true,
    machines: {
      hub: {
        status: (id) => machine.hub.status(id),
        call: (id, request, options) => machine.hub.call(id, request, options),
      },
    },
    guide: createAppGuide(judge),
  });
  const fixture = await setup(voice ? { toolSources: [source], quietMs: ROUTER_QUIET_MS, toolsOnDemand: true } : {});
  const { db, owner, org, agent } = fixture;
  const children: Bun.Subprocess[] = [];
  let call: Awaited<ReturnType<typeof voiceBridge>> | undefined;
  try {
    const name = `QA ${process.platform}`;
    const { machineId } = await pairMachine(fixture, owner.id, org.id, { name, os: process.platform });
    if (voice) await ensureRightHand(db, org.id);
    const agentId = voice ? await rightHandId(db, org.id) : agent.id;
    assert(agentId);
    const scopeId = voice ? (await seatOf(db, org.id, owner.id))?.id : agent.id;
    assert(scopeId);
    await db
      .update(schema.agents)
      .set({ machineId: voice ? null : machineId, approvalsLevel: "never" })
      .where(eq(schema.agents.id, agentId));
    await grantScopes(db, org.id, agentId, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);
    machine = fakeHub({ machineId, orgId: org.id });
    machine.s.status = {
      kind: "connected",
      name,
      os: process.platform,
      protocol: PERSON_APPS_PROTOCOL,
      executors: { apps: { available: true, code: "apps_opted_in" } },
    };
    let approvedRef: string | undefined;
    let readStarted = 0;
    let readEnded = 0;
    let dispatched = 0;
    let returned = 0;
    machine.s.respond = async (request) => {
      assert(request.op === "apps.run" && request.agent?.id === scopeId);
      assert(request.command === "snapshot" || request.command === (click ? "click" : "hover"));
      if (request.command !== "snapshot") {
        assert(approvedRef && request.args.length === 1 && request.args[0] === approvedRef);
        approvedRef = undefined;
        rmSync(eventFile, { force: true });
        dispatched = performance.now();
      }
      if (request.command === "snapshot") readStarted = performance.now();
      const result = await control.run(request.agent, request);
      if (request.command === "snapshot") readEnded = performance.now();
      if (request.command !== "snapshot") returned = performance.now();
      return result;
    };
    const tools = createToolGateway({ sources: [source] });
    const entered = () => (existsSync(`${receipt}.hover`) ? readFileSync(`${receipt}.hover`, "utf8") : "");
    if (linux) children.push(Bun.spawn(["openbox", "--sm-disable"], { stderr: "inherit" }));
    const form = Bun.spawn(command, { stderr: "inherit" });
    children.push(form);
    let app = "";
    const startup = AbortSignal.timeout(10000);
    while (!app) {
      startup.throwIfAborted();
      for (const child of children) assert.equal(child.exitCode, null, "Fixture exited early");
      await Bun.sleep(25);
      if (!existsSync(receipt)) continue;
      // The form writes its receipt before AppKit places the window under the existing cursor.
      if (process.platform === "darwin" && !existsSync(`${receipt}.cursor-ready`)) continue;
      const listed = await control.run(
        { id: scopeId, handle: agent.handle },
        { command: "list-apps", args: [] },
        startup,
      );
      if (!listed.ok && listed.error.code === "ACTION_NOT_SUPPORTED") continue;
      assert(listed.ok, JSON.stringify(listed));
      const { apps } = listed.data as { apps: { pid: number; name: string }[] };
      app = apps.find((entry) => entry.pid === form.pid)?.name ?? "";
      if (app) assert.equal(apps.filter((entry) => entry.name === app).length, 1);
    }
    const dm = voice ? await openPersonAgentDm(db, org.id, owner.id, agentId) : null;
    if (dm) call = await voiceBridge(fixture, dm.id, agentId);
    if (call) {
      const initial = entered();
      const rejected = click
        ? ["Clique em Ausente."]
        : ["Aponte para Ausente", "Me mostra onde fica o campo Dráft.", "Show me where the Apply field is."];
      for (const phrase of rejected) {
        const misses = call.misses();
        await call.request(phrase, app, true);
        await drainOutbox(db, fixture.handlers);
        assert.equal(call.misses(), misses + 1);
        assert.equal(call.changes(), 0);
        assert.equal(entered(), initial);
        assert.deepEqual(
          machine.calls.splice(0).map((request) => request.op === "apps.run" && request.command),
          ["snapshot"],
        );
        assert.equal((await db.select().from(schema.approvals)).length, 0);
        assert.equal(fixture.provider.calls.length, 0);
        assert.equal(judge.calls.length, 0);
        console.log(JSON.stringify({ rejected: phrase, commands: ["snapshot"], approvals: 0 }));
      }
    }
    const samples: Record<string, number[]> = {};
    let fieldNext = true;
    let fieldRequests = 0;
    const directions = [
      "Show me where the Draft field is.",
      "Me mostra onde fica o campo Draft, sem clicar.",
      "Aponte para o campo Draft, sem clicar.",
      "Point to the Draft field.",
    ];
    for (let round = 1; round <= rounds; round++) {
      const ctx = dm ? null : await runContext(fixture);
      const before = entered();
      const guide = !click && before === "Apply" ? (voice && !fieldNext ? "Cancel" : "Draft") : "Apply";
      if (before === "Apply") fieldNext = !fieldNext;
      const shortPoint = voice && !click && guide === "Apply" && round % 4 < 2;
      const translated =
        voice && !click && round % 5 === 0 && guide !== "Draft"
          ? guide === "Apply"
            ? "Me mostra onde posso aplicar."
            : "Me mostra onde posso cancelar."
          : undefined;
      const informal =
        voice && !click && guide !== "Draft"
          ? [
              `Me aponta o botão ${guide}, sem clicar.`,
              `Coloca o mouse em cima do botão ${guide}.`,
              `Mostra pra mim onde fica o botão ${guide}.`,
            ][round % 9]
          : undefined;
      const direction =
        translated ??
        informal ??
        (voice && !click && guide === "Apply" && round % 6 < 4
          ? round % 6 < 2
            ? "Doug, leva o mouse até o botão Apply, sem clicar."
            : "Move the cursor to Apply, but don't click."
          : undefined);
      const request =
        direction ??
        (shortPoint
          ? `Aponte para ${guide}`
          : click
            ? voice
              ? round % 2
                ? "Clique em apply."
                : `Click Apply in ${app}.`
              : "Clique uma vez em Apply no aplicativo de teste."
            : voice
              ? guide === "Draft"
                ? (directions[fieldRequests++ % directions.length] ?? "Me mostra o campo Draft.")
                : round % 4 === 3
                  ? `Show me where the ${guide} button is.`
                  : round % 2
                    ? `Aponte para o botão ${guide} sem clicar.`
                    : `Point to the ${guide} button in ${app}, without clicking.`
              : guide === "Apply"
                ? round % 4 < 2
                  ? "Onde fica o botão Apply?"
                  : "Show me the Apply button."
                : round % 4 < 2
                  ? "Me mostra o campo Draft"
                  : "Where is the Draft field?");
      const why = `Me mostra onde fica ${guide} em ${app}, sem clicar.`;
      let submitted = 0;
      const invoke = async (name: string, input: Record<string, unknown>) => {
        if (ctx) return tools.invoke(ctx, { toolUseId: crypto.randomUUID(), name, input });
        assert(dm);
        const plans = fixture.provider.calls.length;
        assert(call);
        const changes = call.changes();
        const posted = await call.request(
          request,
          direction || shortPoint || round % 2 || guide === "Draft" ? app : undefined,
          guide === "Draft" ? fieldRequests % 2 === 0 : direction ? round % 4 < 2 : shortPoint || round % 4 === 1,
        );
        submitted = performance.now();
        await drainOutbox(db, fixture.handlers);
        assert(call.changes() > changes, "Missing desktop approval notification");
        assert.equal(fixture.provider.calls.length, plans, "Unexpected planner before confirmation");
        const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, posted.id));
        assert(run?.status === "waiting_approval");
        const [approval] = await db.select().from(schema.approvals).where(eq(schema.approvals.runId, run.id));
        assert(approval?.messageId);
        return { type: "approval" as const, approval };
      };
      const start = performance.now();
      const action = click
        ? { do: "click", app, button: guide, why: request }
        : { do: "point", app, guide: request, why };
      const requestStart = queryTotals.count;
      const card = await invoke("apps_act", action);
      const toCard = queryTotals.count - requestStart;
      assert.equal(judge.calls.length, 0);
      const requested = performance.now();
      assert(readStarted >= (voice ? submitted : start) && readEnded >= readStarted && requested >= readEnded);
      const snapshotMs = readEnded - readStarted;
      const afterSnapshot = requested - readEnded;
      const beforeSnapshot = readStarted - (voice ? submitted : start);
      assert(card.type === "approval", JSON.stringify(card));
      const { id, params, approvers, status } = card.approval;
      const ref = params.ref;
      assert(typeof ref === "string" && /^@[a-z0-9]+:e\d+$/.test(ref));
      assert.equal(status, "pending");
      assert.deepEqual(params, { do: click ? "click" : "point", ref, personalMachineId: machineId });
      assert(card.approval.title.includes(app) && card.approval.title.endsWith(JSON.stringify(guide)));
      assert(approvers?.personal && approvers.required);
      assert.deepEqual(approvers.userIds, [owner.id]);
      assert.equal(machine.calls.length, 1);
      assert.equal(entered(), before);
      const conversation = { server: "local", orgId: org.id, channelId: card.approval.channelId, agentId };
      const review = new PointerPointReview(async (server, method, path, body, beforeSend) => {
        assert.equal(server, conversation.server);
        const base = `/api/app/organizations/${org.id}/approvals/${id}`;
        if (method === "GET") {
          assert.equal(path, base);
          return { status: 200, body: JSON.stringify(await getApproval(db, owner.id, org.id, id)) };
        }
        assert.equal(method, "POST");
        beforeSend?.();
        assert.equal(path, click ? `${base}/approve-click` : `${base}/approve-point`);
        const { pointVersion, clickVersion } = JSON.parse(body ?? "{}");
        if (click) assert.match(clickVersion, /^[a-f0-9]{64}$/);
        else assert.match(pointVersion, /^[a-f0-9]{64}$/);
        const view = await decideApproval(fixture, owner.id, org.id, id, {
          decision: "approve",
          pointVersion,
          clickVersion,
        });
        return { status: 200, body: JSON.stringify(view) };
      });
      const [message] = card.approval.messageId
        ? await db.select().from(schema.messages).where(eq(schema.messages.id, card.approval.messageId))
        : await db
            .insert(schema.messages)
            .values({
              orgId: org.id,
              channelId: conversation.channelId,
              authorType: "agent",
              authorAgentId: agentId,
              body: card.approval.title,
              meta: { approvalId: id },
            })
            .returning();
      assert(message);
      if (!voice) await db.update(schema.approvals).set({ messageId: message.id }).where(eq(schema.approvals.id, id));
      review.bind(conversation, card.approval.createdAt.getTime());
      const prompt = await review.inspect(conversation, {
        messages: [{ ...message, createdAt: message.createdAt.toISOString() }],
      });
      assert(prompt, "Expected a verified control card for this conversation");
      assert(prompt.label.includes(app) && prompt.label.includes(guide));
      assert.equal(entered(), before);
      const shown = performance.now();
      if (click) {
        assert.equal(prompt.click?.button, "Apply");
        assert.equal(readFileSync(receipt, "utf8"), round === 1 ? "Ready" : `Applied ${round - 1}: `);
        await assert.rejects(() => review.decide(prompt.token, "approve", () => true));
        await review.decideClick(prompt.token, "approve", () => true);
      } else await review.decide(prompt.token, "approve", () => true);
      const decided = performance.now();
      const [approved] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
      assert(approved?.status === "approved" && approved.decidedByUserId === owner.id);
      approvedRef = ref;
      const executionStart = queryTotals.count;
      if (ctx) {
        const result = await tools.executeApproved(ctx, approved);
        assert(!result.isError, result.content);
      } else await drainOutbox(db, fixture.handlers);
      const execute = queryTotals.count - executionStart;
      const deadline = AbortSignal.timeout(3000);
      const expected = click ? `Applied ${round}: ` : "Ready";
      while (click ? readFileSync(receipt, "utf8") !== expected : entered() !== guide) {
        deadline.throwIfAborted();
        await Bun.sleep(5);
      }
      const end = performance.now();
      assert(dispatched >= decided && returned >= dispatched);
      const observed = eventTime(readFileSync(eventFile, "utf8"), performance.timeOrigin, dispatched, end);
      assert.equal(markers.length, click ? 0 : 1);
      if (!click) verifyMarker(markers.pop(), readFileSync(`${receipt}.position`, "utf8").trim());
      const commands = machine.calls.splice(0).map((call) => call.op === "apps.run" && call.command);
      assert.deepEqual(commands, click ? ["snapshot", "click", "snapshot"] : ["snapshot", "hover"]);
      assert.equal(readFileSync(receipt, "utf8"), expected);
      const times = {
        request: requested - start,
        ...(voice ? { submit: submitted - start } : {}),
        beforeSnapshot,
        snapshotMs,
        afterSnapshot,
        showCard: shown - requested,
        decision: decided - shown,
        resumeToDispatch: dispatched - decided,
        nativeCommand: returned - dispatched,
        dispatchToEvent: observed - dispatched,
        confirmToEvent: observed - shown,
        afterEvent: end - observed,
        ...(linux
          ? {
              dispatchToGtk: observed - dispatched,
              confirmToGtk: observed - shown,
              afterGtk: end - observed,
            }
          : {}),
        [click ? "confirmToReceipt" : "confirmToHover"]: end - shown,
        total: end - start,
      };
      for (const [phase, ms] of Object.entries(times)) {
        samples[phase] ??= [];
        samples[phase].push(Math.round(ms * 10) / 10);
      }
      console.log(
        JSON.stringify({
          round,
          request,
          guide,
          ref,
          entered: entered(),
          receipt: expected,
          commands,
          ms: times,
          queries: { toCard, execute },
        }),
      );
    }
    const latencyMs = Object.fromEntries(Object.entries(samples).map(([phase, times]) => [phase, latency(times)]));
    const routingCalls = fixture.judgeCalls.filter(
      ({ kind }) => kind === "auto_model" || kind === "tool_groups",
    ).length;
    if (voice) {
      assert.equal(fixture.provider.calls.length, 0, "Unexpected planner for a direct voice command or its receipt");
      assert.equal(routingCalls, 0, "Unexpected judge for a direct voice command");
    }
    console.log(
      JSON.stringify({
        platform: process.platform,
        version,
        rounds,
        passed: rounds,
        voice,
        identity: voice ? "doug-personal-seat" : "assigned-agent",
        click,
        latencyMs,
        routingCalls,
        plannerCalls: fixture.provider.calls.length,
        judgeCalls: judge.calls.length,
      }),
    );
  } finally {
    control.stopAll();
    call?.close();
    for (const child of children.reverse()) {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
    await fixture.close();
  }
}

if (import.meta.main) {
  const [bin, rounds = "10", mode, worker] = process.argv.slice(2);
  assert(!mode || mode === "--click" || mode === "--point" || mode === "--voice" || mode === "--voice-point");
  assert(
    ["linux", "win32", "darwin"].includes(process.platform) && bin && /^(?:[1-9]\d?|100)$/.test(rounds),
    "bridge.ts <sidecar dir> [1-100] [--point|--click|--voice|--voice-point]",
  );
  if (worker === "--worker")
    await bridge(
      join(bin, process.platform === "win32" ? "agent-desktop.exe" : "agent-desktop"),
      Number(rounds),
      mode === "--click" || mode === "--voice",
      mode === "--voice" || mode === "--voice-point",
    );
  else {
    const home = mkdtempSync(join(tmpdir(), "native-apps-qa-"));
    try {
      const linux = process.platform === "linux";
      const cmd = [
        ...(linux ? ["xvfb-run", "-a", "dbus-run-session", "--"] : []),
        process.execPath,
        "--no-env-file",
        "--install=disable",
        import.meta.path,
        resolve(bin),
        rounds,
        mode ?? "--point",
        "--worker",
      ];
      const result = Bun.spawnSync(cmd, {
        cwd: home,
        env: linux
          ? {
              PATH: "/usr/bin:/bin",
              LANG: "C.UTF-8",
              HOME: home,
              TMPDIR: home,
              XDG_RUNTIME_DIR: home,
              GDK_BACKEND: "x11",
              NO_AT_BRIDGE: "0",
            }
          : process.env,
        stdout: "inherit",
        stderr: "inherit",
      });
      if (!result.success) process.exitCode = result.exitCode || 1;
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
