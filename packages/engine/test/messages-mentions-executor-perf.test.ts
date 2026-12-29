import { afterEach, describe, expect, test } from "bun:test";
import { channelTopic, MACHINE_PROTOCOL_VERSION, orgTopic } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  addChannelMember,
  type Brain,
  type BrainEvent,
  COMPUTER_BUSY_RETRY_MS,
  createAgent,
  createJobHandlers,
  drainOutbox,
  insertMessage,
  listMembers,
  type MachineStatus,
  mentionsByName,
  postPersonMessage,
  type ToolSource,
  unreachedAgents,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Exact pre-optimization `mentionsByName` algorithm used as a parity oracle. */
const REF_CODE_OR_LINK = /```[\s\S]*?(?:```|$)|`[^`\n]+`|\[[^\]]*\]\([^)\s]*\)|https?:\/\/\S+/;
function referenceMentionsByName(
  body: string,
  members: { name: string | null; handle: string | null; person: boolean }[],
  outsiders: (string | null)[] = [],
): string {
  const key = (name: string) => name.trim().normalize("NFC").toLowerCase();
  const named = new Map<string, typeof members>();
  for (const m of members) {
    const name = key(m.name ?? "");
    if (name) named.set(name, [...(named.get(name) ?? []), m]);
  }
  const elsewhere = outsiders.map((n) => key(n ?? "")).filter((n) => n.includes(" "));
  if (named.size === 0 && elsewhere.length === 0) return body;
  const handles = new Set(members.map((m) => m.handle));
  const names = [...new Set([...named.keys(), ...elsewhere].flatMap((n) => [n, n.normalize("NFD")]))]
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const mention = new RegExp(
    `${REF_CODE_OR_LINK.source}|(^|[^\\p{L}\\p{N}_@./])@(${names})(?![\\p{L}\\p{N}_@/-]|\\.[\\p{L}\\p{N}])`,
    "giu",
  );
  return body.replace(mention, (whole, before: string | undefined, written: string | undefined) => {
    if (written === undefined) return whole;
    const name = key(written);
    if (handles.has(name)) return whole;
    const [one, other] = named.get(name) ?? [];
    if (!one || other) return `${before}${written}`;
    return one.person && one.handle ? `${before}@${one.handle}` : whole;
  });
}

describe("mentionsByName parity across Unicode, ambiguity, handles and large orgs", () => {
  test("matches the reference implementation on every Unicode, boundary, handle-shadowing and ambiguity edge case", () => {
    const person = (name: string | null, handle: string | null) => ({ name, handle, person: true });
    const agent = (name: string | null, handle: string | null) => ({ name, handle, person: false });

    const cases: {
      label: string;
      body: string;
      members: { name: string | null; handle: string | null; person: boolean }[];
      outsiders?: (string | null)[];
    }[] = [
      {
        label: "NFC and NFD accented multi-word names",
        body: `${"@João Vitor Araújo".normalize("NFD")} e @Cláudia Reis, oi!`,
        members: [person("João Vitor Araújo", "joao"), person("Cláudia Reis", "claudia")],
      },
      {
        label: "prefix before combining mark in NFD text",
        body: "Oi @a\u0301 e @Joa\u0303o",
        members: [person("a", "a-handle"), person("Joa", "joa-handle"), person("João", "joao-handle")],
      },
      {
        label: "multi-combining-mark NFD (Vietnamese)",
        body: "Veja @a\u0302\u0301 e @a\u0302\u0301 Silva",
        members: [person("â", "a-circ"), person("ấ Silva", "a-silva")],
      },
      {
        label: "handle owned by a member whose own name does not appear in body",
        body: "@Dev olha isso e @Dev Lima também",
        members: [person("Beatriz Oliveira", "dev"), person("Dev", "dev-2"), person("Dev Lima", "dev-lima")],
      },
      {
        label: "handle shadowing vs multi-word outsider sharing first word",
        body: "@Lia Mota viu, mas @Lia não",
        members: [person("Lia", "lia")],
        outsiders: ["Lia Mota", "  Lia  "],
      },
      {
        label: "longest-first nested names and in-channel override of outsider",
        body: "@Lia Mota Silva, @Lia Mota, @Lia",
        members: [person("Lia", "lia-1"), person("Lia Mota", "lia-2"), person("Lia Mota Silva", "lia-3")],
        outsiders: ["Lia Mota"],
      },
      {
        label: "50 ambiguous twins with the same name",
        body: "Oi @Ana Souza, e @João Vitor Araújo",
        members: [
          ...Array.from({ length: 50 }, (_, i) => person("Ana Souza", `ana-${i}`)),
          person("João Vitor Araújo", "joao"),
        ],
      },
      {
        label: "agent + person sharing a name becomes ambiguous; unique agent stays verbatim",
        body: "@Ana Souza e @Robo Helper",
        members: [person("Ana Souza", "ana"), agent("Ana Souza", "ana-bot"), agent("Robo Helper", "robo")],
      },
      {
        label: "Unicode simple case-folding quirks (Greek sigma, long-s, micro, sharp-s, Turkish dotted I, Kelvin)",
        body: "@ς @ſ @µ @ẞ @ß @İ @i\u0307 @K @K",
        members: [
          person("Σ", "sigma"),
          person("s", "ess"),
          person("μ", "mu"),
          person("ß", "sz"),
          person("İ", "dotted-i"),
          person("k", "kay"),
        ],
      },
      {
        label: "special case-fold handle matching on Greek final sigma",
        body: "oi @ς",
        members: [person("Σ", "ς")],
      },
      {
        label: "non-word-starting names (punctuation, emoji, composed symbol NFC/NFD, circled letter)",
        body: "@(Admin) @.Net Bot @🚀 Bot @=\u0338bot @≠bot @ⓐdmin",
        members: [
          person("(Admin)", "admin"),
          person(".Net Bot", "dotnet"),
          person("🚀 Bot", "rocket"),
          person("≠bot", "neq"),
          person("Ⓐdmin", "circled"),
        ],
      },
      {
        label: "regex metacharacters inside names",
        body: "Fala @Ana (QA) e @C++ [core]",
        members: [person("Ana (QA)", "ana-qa"), person("C++ [core]", "cpp")],
      },
      {
        label: "code spans, fenced code, links, emails, package scopes, domains, bare @ at EOF",
        body: "```\n@João Vitor Araújo\n```\n`@João Vitor Araújo` [@João Vitor Araújo](https://x.dev) https://x.dev/@João dev@João.com @João/kit @João.dev @João! @",
        members: [person("João Vitor Araújo", "joao"), person("João", "joao-1")],
      },
      {
        label: "person with null handle keeps text verbatim",
        body: "Oi @Sem Handle aqui",
        members: [person("Sem Handle", null)],
      },
      {
        label: "leading and trailing whitespace in stored names",
        body: "Oi @João Vitor!",
        members: [person("  João Vitor  ", "jv")],
        outsiders: ["  Outro Nome  ", "  SoUma  "],
      },
      {
        label: "no @ in message or whitespace after @",
        body: "Sem arroba ou @ vazio",
        members: [person("João", "joao")],
      },
    ];

    for (const c of cases) {
      expect(mentionsByName(c.body, c.members, c.outsiders), c.label).toBe(
        referenceMentionsByName(c.body, c.members, c.outsiders),
      );
    }

    // 500-member adverse org parity check across varied message shapes.
    const bigMembers = [
      agent("Dev", "dev"),
      person("João Vitor Araújo", "joao"),
      ...Array.from({ length: 198 }, (_, i) => person(`Pessoa ${i} Silva`, `p-${i}`)),
    ];
    const bigOutsiders = ["Cláudia Reis", ...Array.from({ length: 299 }, (_, i) => `Externo ${i} Araújo`)];
    for (const body of [
      "@dev tudo certo por aqui",
      "O @João Vitor Araújo pode olhar? A @Cláudia Reis não está aqui.",
      "@João Vitor Araújo".normalize("NFD"),
      "Enviei para dev@dougbot.app e https://medium.com/@author",
      "Nada de menções aqui",
      "@Pessoa 42 Silva e @Externo 199 Araújo",
    ]) {
      expect(mentionsByName(body, bigMembers, bigOutsiders)).toBe(
        referenceMentionsByName(body, bigMembers, bigOutsiders),
      );
    }
  });
});

describe("messages.ts query skipping and concurrency invariants", () => {
  test("withNamedMentions skips DB lookups on email/URL-only agent messages and pipelines lookups on real @mentions", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "Beatriz Araújo");
    await listMembers(f.db, f.org.id);
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });

    let orgMemberSelects = 0;
    let inFlightSelects = 0;
    let maxConcurrentSelects = 0;

    const wrapSelect = (obj: unknown): unknown => {
      if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return obj;
      return new Proxy(obj as object, {
        get(t, prop) {
          if (prop === "from") {
            const fromFn = Reflect.get(t, prop, t) as (...args: unknown[]) => unknown;
            return (...args: unknown[]) => {
              if (args[0] === schema.organizationMembers) orgMemberSelects++;
              return wrapSelect(fromFn.apply(t, args));
            };
          }
          if (prop === "then") {
            const thenFn = Reflect.get(t, prop, t);
            if (typeof thenFn !== "function") return thenFn;
            return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
              inFlightSelects++;
              maxConcurrentSelects = Math.max(maxConcurrentSelects, inFlightSelects);
              const finish = () => {
                inFlightSelects--;
              };
              const p = yieldTurn().then(() => new Promise((res, rej) => thenFn.call(t, res, rej)));
              return p
                .then(
                  (v) => {
                    finish();
                    return v;
                  },
                  (e) => {
                    finish();
                    throw e;
                  },
                )
                .then(onFulfilled, onRejected);
            };
          }
          const val = Reflect.get(t, prop, t);
          return typeof val === "function" ? (...args: unknown[]) => wrapSelect(val.apply(t, args)) : val;
        },
      });
    };

    const wrapDb = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(t, prop) {
          if (prop === "transaction") {
            const txFn = Reflect.get(t, prop, t) as (cb: (tx: object) => unknown, ...rest: unknown[]) => unknown;
            return (cb: (tx: object) => unknown, ...rest: unknown[]) =>
              txFn.call(t, (tx: object) => cb(wrapDb(tx)), ...rest);
          }
          if (prop === "select") {
            const selFn = Reflect.get(t, prop, t) as (...args: unknown[]) => unknown;
            return (...args: unknown[]) => wrapSelect(selFn.apply(t, args));
          }
          const val = Reflect.get(t, prop, t);
          return typeof val === "function" ? val.bind(t) : val;
        },
      });

    const trackedDb = wrapDb(f.db);

    // 1. Email/URL-only agent reply: has `/@\p{L}/u` but no valid `@` mention boundary -> 0 org member lookups.
    const emailMsg = await insertMessage(trackedDb, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
      body: "Enviei para dev@dougbot.app e https://medium.com/@author",
    });
    expect(emailMsg.body).toBe("Enviei para dev@dougbot.app e https://medium.com/@author");
    expect(orgMemberSelects).toBe(0);

    // 2. Real @Full Name mention: runs `people` and `teammates` concurrently and resolves to handle + user id.
    maxConcurrentSelects = 0;
    const mentionMsg = await insertMessage(trackedDb, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
      body: "O @Beatriz Araújo pode revisar?",
    });
    expect(mentionMsg.body).toBe("O @beatriz pode revisar?");
    expect(mentionMsg.mentionedUserIds).toEqual([bia.id]);
    expect(orgMemberSelects).toBe(1);
    expect(maxConcurrentSelects).toBeGreaterThanOrEqual(2);
  });

  test("unreachedAgents runs admitTaskAgents and admitFileAgents concurrently before checking channel membership", async () => {
    f = await setup();
    const outsider = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Vera", handle: "vera", role: "Helper", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );

    let inFlightExecutes = 0;
    let maxConcurrentExecutes = 0;
    const trackedDb = new Proxy(f.db, {
      get(t, prop) {
        if (prop === "execute") {
          const execFn = Reflect.get(t, prop, t) as (...args: unknown[]) => Promise<unknown>;
          return (...args: unknown[]) => {
            inFlightExecutes++;
            maxConcurrentExecutes = Math.max(maxConcurrentExecutes, inFlightExecutes);
            return yieldTurn()
              .then(() => execFn.apply(t, args))
              .finally(() => {
                inFlightExecutes--;
              });
          };
        }
        const val = Reflect.get(t, prop, t);
        return typeof val === "function" ? val.bind(t) : val;
      },
    });

    const missed = await unreachedAgents(trackedDb, {
      orgId: f.org.id,
      channelId: f.general.id,
      authorAgentId: f.agent.id,
      body: `@${outsider.handle} pode ver?`,
    });
    expect(missed).toEqual(["vera"]);
    expect(maxConcurrentExecutes).toBeGreaterThanOrEqual(2);
  });
});

describe("executor.ts concurrency and commit-before-broadcast invariants", () => {
  test("leaveLine commits waitingMachineId=null first, then fans out broadcasts concurrently and tolerates best-effort failures", async () => {
    f = await setup();
    const fx = f;
    const paired = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "MacBook",
      hostname: "mac",
      os: "darwin",
      arch: "arm64",
      version: "0.9.0",
      protocol: MACHINE_PROTOCOL_VERSION,
      workspace: "/tmp/test-ws",
      exec: true,
    });
    await fx.db
      .update(schema.agents)
      .set({ machineId: paired.machineId, brain: "claude_code" })
      .where(eq(schema.agents.id, fx.agent.id));
    await fx.db.update(schema.providerCredentials).set({ revokedAt: new Date() });

    let room = false;
    let observeLeaveLine = false;
    let inFlightPublishes = 0;
    let maxConcurrentPublishes = 0;
    let waitingMachineOnFirstBroadcast: string | null | undefined;
    const leaveLineEvents: string[] = [];

    const origPublish = fx.pubsub.publish.bind(fx.pubsub);
    fx.pubsub.publish = async (topic, event) => {
      if (!observeLeaveLine) {
        await origPublish(topic, event);
        return;
      }
      const evType =
        event.type === "org.broadcast"
          ? String((event.event as { type?: string } | undefined)?.type ?? event.type)
          : event.type;
      leaveLineEvents.push(evType);
      inFlightPublishes++;
      maxConcurrentPublishes = Math.max(maxConcurrentPublishes, inFlightPublishes);
      try {
        if (waitingMachineOnFirstBroadcast === undefined) {
          const [row] = await fx.db
            .select({ waitingMachineId: schema.agentRuns.waitingMachineId })
            .from(schema.agentRuns);
          waitingMachineOnFirstBroadcast = row?.waitingMachineId ?? null;
        }
        await yieldTurn();
        // Simulate a best-effort org status broadcast error: leaveLine must still finish cleanly.
        if (evType === "agent.status") throw new Error("transient status publish error");
        await origPublish(topic, event);
      } finally {
        inFlightPublishes--;
      }
    };

    const channelSeen: string[] = [];
    const orgSeen: string[] = [];
    fx.pubsub.subscribe(channelTopic(fx.general.id), (e) => {
      if (observeLeaveLine) channelSeen.push(e.type);
    });
    fx.pubsub.subscribe(orgTopic(fx.org.id), (e) => {
      const inner = (e as { event?: { type?: string } }).event?.type;
      if (observeLeaveLine && inner) orgSeen.push(inner);
    });

    const brain: Brain = {
      kind: "claude_code",
      async *run(): AsyncGenerator<BrainEvent> {
        if (!room) {
          yield { type: "error", code: "busy", message: "The computer is busy.", retryable: true };
          return;
        }
        observeLeaveLine = true;
        yield { type: "text_delta", text: "Pronto." };
        yield { type: "done", text: "Pronto." };
      },
    };
    const statusOf = (id: string): MachineStatus => ({
      id,
      orgId: fx.org.id,
      name: "MacBook",
      online: true,
      execAllowed: true,
      os: "darwin",
      protocol: MACHINE_PROTOCOL_VERSION,
      executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
    });
    const handlers = createJobHandlers({
      ...fx.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id) },
    });

    await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "@dev oi",
    });
    await drainOutbox(fx.db, handlers);

    room = true;
    await drainOutbox(fx.db, handlers, { now: new Date(Date.now() + COMPUTER_BUSY_RETRY_MS + 1_000) });

    // DB update committed BEFORE the first broadcast fired.
    expect(waitingMachineOnFirstBroadcast).toBeNull();
    // All 5 leaveLine broadcasts (thinking, claimed, running, agent.status, computer.queue) fanned out concurrently.
    expect(maxConcurrentPublishes).toBeGreaterThanOrEqual(5);
    expect(leaveLineEvents.slice(0, 5)).toEqual([
      "agent.thinking",
      "message.claimed",
      "agent.run",
      "agent.status",
      "computer.queue",
    ]);
    // Channel subscribers still saw thinking/claimed/running before typing, and org saw computer.queue despite status error.
    expect(channelSeen.indexOf("agent.thinking")).toBeLessThan(channelSeen.indexOf("agent.typing"));
    expect(channelSeen).toContain("message.claimed");
    expect(channelSeen).toContain("agent.run");
    expect(orgSeen).toContain("computer.queue");
    const [done] = await fx.db.select().from(schema.agentRuns);
    expect(done?.status).toBe("done");
  });

  test("deliverSteering persists saveTranscript and addRunStep concurrently and commits both before publishing agent.run.read", async () => {
    let threadId = "";
    let steeredId = "";
    let observeSteer = false;
    let fx!: Fixture;

    const slowTool: ToolSource = {
      name: "slow",
      tools: async () => [
        {
          name: "build",
          description: "Build the project",
          scope: "",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          async execute() {
            steeredId = (
              await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
                body: "usa a branch dev",
                threadId,
              })
            ).id;
            observeSteer = true;
            return { content: "build ok" };
          },
        },
      ],
    };

    f = await setup({
      toolSources: [slowTool],
      reply: (_req: ModelRequest, call: number) =>
        call === 1 ? { chunks: ["Compilando."], toolUses: [{ name: "build", input: {} }] } : { chunks: ["Feito."] },
    });
    fx = f;

    let activeUpdates = 0;
    let activeExecutes = 0;
    let overlappedUpdateAndExecute = false;

    const wrapOp = (obj: unknown, kind: "update" | "execute"): unknown => {
      if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return obj;
      return new Proxy(obj as object, {
        get(t, prop) {
          if (prop === "then") {
            const thenFn = Reflect.get(t, prop, t);
            if (typeof thenFn !== "function") return thenFn;
            return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
              if (kind === "update") activeUpdates++;
              else activeExecutes++;
              if (activeUpdates > 0 && activeExecutes > 0) overlappedUpdateAndExecute = true;
              const release = () => {
                if (kind === "update") activeUpdates--;
                else activeExecutes--;
              };
              const p = yieldTurn().then(() => new Promise((res, rej) => thenFn.call(t, res, rej)));
              return p
                .then(
                  (v) => {
                    release();
                    return v;
                  },
                  (e) => {
                    release();
                    throw e;
                  },
                )
                .then(onFulfilled, onRejected);
            };
          }
          const val = Reflect.get(t, prop, t);
          return typeof val === "function" ? (...args: unknown[]) => wrapOp(val.apply(t, args), kind) : val;
        },
      });
    };

    const trackedDb = new Proxy(fx.db, {
      get(t, prop) {
        const val = Reflect.get(t, prop, t);
        if (prop === "update" || prop === "execute") {
          return (...args: unknown[]) => {
            const res = (val as (...a: unknown[]) => unknown).apply(t, args);
            return observeSteer ? wrapOp(res, prop) : res;
          };
        }
        return typeof val === "function" ? val.bind(t) : val;
      },
    });

    let transcriptHasSteeredOnRead = false;
    let stepHasSteeredOnRead = false;
    const origPublish = fx.pubsub.publish.bind(fx.pubsub);
    fx.pubsub.publish = async (topic, event) => {
      if (event.type === "agent.run.read") {
        observeSteer = false;
        // Both DB writes must already be committed before `agent.run.read` notifies clients.
        const [run] = await fx.db.select().from(schema.agentRuns);
        transcriptHasSteeredOnRead = JSON.stringify(run?.transcript ?? {}).includes("usa a branch dev");
        const steps = await fx.db.select().from(schema.agentRunSteps);
        stepHasSteeredOnRead = steps.some(
          (s) =>
            s.kind === "context" &&
            Array.isArray((s.data as { steeredMessageIds?: unknown }).steeredMessageIds) &&
            (s.data as { steeredMessageIds: string[] }).steeredMessageIds.includes(steeredId),
        );
      }
      await origPublish(topic, event);
    };

    const handlers = createJobHandlers({ ...fx.jobDeps, db: trackedDb });
    const question = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "@dev compila",
    });
    threadId = question.id;
    await drainOutbox(fx.db, handlers);

    expect(overlappedUpdateAndExecute).toBe(true);
    expect(transcriptHasSteeredOnRead).toBe(true);
    expect(stepHasSteeredOnRead).toBe(true);
    expect(JSON.stringify(fx.provider.calls[1]?.request.messages.at(-1))).toContain("usa a branch dev");
    const [done] = await fx.db.select().from(schema.agentRuns);
    expect(done?.status).toBe("done");
  });
});
