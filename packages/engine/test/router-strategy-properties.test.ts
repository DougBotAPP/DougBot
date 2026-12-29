import { expect, test } from "bun:test";
import { summarizeGrants } from "../src/capabilities";
import {
  DEFAULT_ROUTER_POLICY,
  parseRouterJson,
  type RoutingInput,
  routerPrompt,
  scoresOf,
  selectAgents,
} from "../src/router";
import { createJevRouterStrategy } from "../src/router-jev";

// b8d6170d66. A shared module cache can hide a cycle when the suite runs in a different order.
for (const first of ["router", "messages", "judge", "router-jev"]) {
  test(`routing rules initialize when ${first} loads first`, () => {
    const code = `import "../src/${first}";
      import { SPOKEN_TO, ROUTER_SYSTEM } from "../src/router";
      if (!SPOKEN_TO || !ROUTER_SYSTEM.includes(SPOKEN_TO)) throw Error("missing addressing rules");`;
    const result = Bun.spawnSync([process.execPath, "-e", code], { cwd: import.meta.dir });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }, 15000);
}

// 8c6b58b29b, 2abec9a34c. The specialist has the tool, but the speaker is asked to consult them.
test("the two strategies keep grants attached to their agent and identify the speaker across handoffs", async () => {
  for (const [speaker, specialist] of [
    ["ada", "theo"],
    ["theo", "ada"],
    ["none", "constructor"],
  ] as const) {
    for (const reverse of [false, true]) {
      for (const scope of ["connector:*", "tool:fetch", "*", "deny:fetch"]) {
        const app = "Project Tracker";
        const allowed = scope !== "deny:fetch";
        const candidates = [speaker, specialist].map((handle) => ({
          handle,
          agentId: handle,
          name: handle,
          role: "",
          about: "",
          can: summarizeGrants(handle === specialist ? [{ scope, connectionLabel: scope === "*" ? null : app }] : [], [
            app,
          ]),
        }));
        if (reverse) candidates.reverse();
        const input: RoutingInput = {
          orgId: "o",
          authorUserId: "u",
          channel: { id: "c", name: "general", topic: "" },
          thread: [{ author: `@${speaker}`, body: "I can check." }],
          message: { id: "m", author: "Sam", body: `Ask ${specialist} whether the PR is up.` },
          continuityHandle: speaker,
          candidates,
        };
        const { prompt, system } = routerPrompt(input);
        const rule = "A follow-up that names another agent only as someone to ask";
        expect(system).toContain(rule);
        expect(prompt).toContain(`just talking with @${speaker}`);
        const choice = speaker === "none" ? "@none" : speaker;
        const llm = scoresOf(
          input,
          parseRouterJson({
            needs_agent: 1,
            addressee: choice,
            scores: candidates.map(({ handle }) => ({ handle, score: Number(handle === specialist) })),
          }),
        );
        const strategy = createJevRouterStrategy({
          key: "test",
          recordUsage: async () => {},
          fetch: (async (_url, init) => {
            const { state, questions } = JSON.parse(String(init?.body));
            expect(state.agent_just_talking).toBe(`@${speaker}`);
            expect(questions.addressee.instructions).toContain(rule);
            expect(questions.addressee.instructions).toContain("agent_just_talking");
            const answers: Record<string, unknown> = {
              needs_agent: { noul: 1 },
              addressee: { probabilities: { [choice]: 1 } },
            };
            for (const [i, { handle }] of candidates.entries()) {
              const { agent } = questions[`agent_${i}`].instructions;
              expect(agent).toEqual(state.agents_in_channel[i]);
              expect(agent.handle).toBe(`@${handle}`);
              const line = prompt.split("\n").find((s) => s.startsWith(`- @${handle}:`));
              for (const can of [
                line,
                agent.can,
                questions.best_agent.criteria[handle === "none" ? "@none" : handle],
              ]) {
                expect(can.includes(app)).toBe(allowed && handle === specialist);
              }
              answers[`agent_${i}`] = { noul: handle === specialist ? 1 : 0 };
            }
            return Response.json({ answers });
          }) as typeof fetch,
        });
        for (const result of [llm, await strategy.decide(input)]) {
          expect(result.addressee).toBe(speaker);
          expect(selectAgents(candidates, result, { ...DEFAULT_ROUTER_POLICY, maxHops: 3 })).toEqual([speaker]);
        }
      }
    }
  }
});
