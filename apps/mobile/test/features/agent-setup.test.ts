import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SETUP_STEPS, type SetupRowFacts, setupRow, setupSteps } from "@dougbot/client/lib/setup-checklist";
import { agent, translator } from "./fixtures";

// A new agent's setup checklist on the phone (ADR 0155 §2): the web's words and rules, its own screens.

const src = (f: string) => readFileSync(new URL(`../../src/features/${f}`, import.meta.url), "utf8");

const facts: SetupRowFacts = {
  org: "Acme",
  role: "support",
  granted: null,
  suggested: null,
  channels: null,
  firstChannel: "#suporte",
};

test("its rows say what the web's say, in the agent's voice", async () => {
  const t = await translator("pt-BR");
  expect(setupRow(t, "ai", false, facts).title).toBe("Conectar uma IA");
  expect(setupRow(t, "where", false, facts).title).toBe("Entrar em #suporte");
  const en = await translator("en");
  expect(setupRow(en, "where", false, facts).title).toBe("Join #suporte");
});

test("who sees it on the phone: who manages agents every step, its owner theirs, the right hand none", () => {
  const leo = agent({ id: "a-leo", name: "Leo", ownerUserId: "u-owner", setup: { role: "sales", done: [] } });
  expect(setupSteps(leo, { meId: "u-admin", admin: true })).toEqual(["ai", "apps", "where", "how"]);
  expect(setupSteps(leo, { meId: "u-owner", admin: false })).toEqual(["ai", "where"]);
  expect(setupSteps({ ...leo, builtin: "right_hand" }, { meId: "u-admin", admin: true })).toEqual([]);
  expect(setupSteps({ ...leo, setup: null }, { meId: "u-admin", admin: true })).toEqual([]);
});

test("the DM draws the checklist on top for whoever sets it up, not the first day nor the no-AI line", () => {
  const chat = src("chat/ChatScreen.tsx");
  expect(chat).toContain("const setupSteps = useSetupSteps(dmAgent).length > 0 && !rightHand && !isThread;");
  // Only in the first session: a session started with the pencil opens empty.
  expect(chat).toContain("const setupIntro = setupSteps && !fresh;");
  // No no-AI line over it (nor over the plan hold's).
  expect(chat).toContain("member && !rightHand && !planHeld && !setupIntro");
  expect(chat.match(/<AgentSetupIntro agent=\{dmAgent\} channelId=\{channelId\} \/>/g)?.length).toBe(2);
});

test("each step but thinking is a pushed screen, registered in the stack; thinking opens Connect AI", () => {
  const card = src("agents/setup/SetupCard.tsx");
  expect(card).toContain('if (step === "ai") openConnectAi({ agentId: agent.id });');
  expect(card).toContain("else openSetupStep(agent.id, step);");
  const layout = readFileSync(new URL("../../app/(app)/_layout.tsx", import.meta.url), "utf8");
  expect(layout).toContain('<Stack.Screen name="agent-step/[id]" options={{ ...pushed, ...scrollUnder }} />');
  const steps = src("agents/setup/SetupStepScreen.tsx");
  // Nothing saves until its word on the bar; then the step is confirmed and the screen goes back.
  expect(steps).toContain("await confirm.mutateAsync(step);");
  expect(steps).toContain("goBack();");
});

test("its greeting as the web's: its own role, no help asked over a card all done, apps skipped for the team", async () => {
  const card = src("agents/setup/SetupCard.tsx");
  // A template agent greets in the role it was given, never saying back what it was asked.
  expect(card).toContain(
    "const asked = role || own || agent.instructionsTruncated ? null : askedLine(agent.instructions);",
  );
  // It asks for help only while something is left, latched once the checklist is read.
  expect(card).toContain("if (asks === null && progress.ready) setAsks(!progress.all);");
  expect(card).toContain('asks && !agent.setup?.closed ? t("agentSetup.lead") : null');
  // Closed by a person (ADR 0155 §2, addendum 2026-12-08): the card never shows again, and it has a close.
  expect(card).toContain("agent.setup?.closed ||");
  expect(card).toContain("onClose={() => closeSetup.mutate()}");
  // "Agora não" to apps on Lodi's card is the team's.
  expect(card).toContain('dir.agents.find(isRightHand)?.setup?.done.includes("apps")');
});

test("no step asks who may talk to it: every agent answers the whole team (doug-0201)", () => {
  expect(SETUP_STEPS).toEqual(["ai", "apps", "where", "how"]);
  for (const file of ["agents/setup/SetupCard.tsx", "agents/setup/SetupStepScreen.tsx"])
    expect(src(file)).not.toMatch(/"who"|AudienceFields|agent\.audience|audience\.mode|agentSetup\.who/);
});

test("a personal workspace's rows and screens read its own words", () => {
  const steps = src("agents/setup/SetupStepScreen.tsx");
  expect(steps).toContain('t(modeKey(org, "agentSetup.how.desc"))');
  expect(steps).toContain('t(modeKey(org, "agentSetup.apps.empty"), { org: org?.name ?? "" })');
});
