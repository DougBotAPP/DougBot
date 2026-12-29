import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message, ReactionCount, RunConsultation } from "@dougbot/client";
import { keys } from "@dougbot/client";
import { QueryClient } from "@tanstack/react-query";
import {
  buildConsultationsEnv,
  createReactionStore,
  resolveRunConsults,
} from "../src/features/chat/message-row-env-logic";

const mobileRoot = join(import.meta.dir, "..");
const readMobile = (rel: string) => readFileSync(join(mobileRoot, rel), "utf8");

describe("AppStack runtime isolation", () => {
  test("AppRuntime isolates all 9 void runtime hooks as a sibling of AppStack", () => {
    const layout = readMobile("app/(app)/_layout.tsx");
    expect(layout).toContain("const AppRuntime = memo(function AppRuntime()");
    expect(layout).toContain("const AppStack = memo(function AppStack()");
    expect(layout).toMatch(/<WideShell>\s*<AppRuntime \/>\s*<AppStack \/>\s*<\/WideShell>/);

    const runtimeStart = layout.indexOf("const AppRuntime = memo(function AppRuntime()");
    const stackStart = layout.indexOf("const AppStack = memo(function AppStack()");
    expect(runtimeStart).toBeGreaterThan(-1);
    expect(stackStart).toBeGreaterThan(runtimeStart);

    const runtimeBody = layout.slice(runtimeStart, stackStart);
    const stackBody = layout.slice(stackStart);

    for (const hook of [
      "useUserEvents(",
      "useVaultEvents(",
      "useVoiceOutbox(",
      "useAppIconBadge(",
      "useSounds(",
      "useRememberAgentLooks(",
      "useBoot(",
      "usePrefetchRecent(",
      "useSendWaiting(",
      "useConnection(",
    ]) {
      expect(runtimeBody).toContain(hook);
      expect(stackBody).not.toContain(hook);
    }
  });
});

describe("MessageRowEnvProvider hoisting & targeted reaction store", () => {
  test("createReactionStore notifies only listeners for the updated messageId and cleans up cache subscription", () => {
    const qc = new QueryClient();
    const store = createReactionStore(qc, "org-1");
    let m1Hits = 0;
    let m2Hits = 0;

    const u1 = store.subscribe("m-1", () => m1Hits++);
    const u2 = store.subscribe("m-2", () => m2Hits++);

    const next: ReactionCount[] = [{ reaction: "+1", count: 1, userIds: ["u-1"], agentIds: [] }];
    qc.setQueryData(keys.reactions("org-1", "m-1"), next);
    expect(m1Hits).toBe(1);
    expect(m2Hits).toBe(0);
    expect(store.read("m-1")).toEqual(next);
    expect(store.read("m-2")).toBeUndefined();

    // Other orgs and unrelated queries never wake row listeners
    qc.setQueryData(keys.reactions("org-other", "m-1"), next);
    qc.setQueryData(keys.members("org-1"), []);
    expect(m1Hits).toBe(1);
    expect(m2Hits).toBe(0);

    u1();
    u2();
    qc.setQueryData(keys.reactions("org-1", "m-1"), []);
    expect(m1Hits).toBe(1);
    qc.clear();
  });

  test("buildConsultationsEnv and resolveRunConsults precompute lookups once per channel", () => {
    const qc = new QueryClient();
    const c1: RunConsultation = {
      id: "cons-1",
      agentId: "a-1",
      consultedAgentId: "a-2",
      runId: "run-ask",
      consultedRunId: "run-ans",
      question: "Qual o prazo?",
      status: "answered",
      createdAt: "2026-12-27T10:00:00Z",
      answeredAt: "2026-12-27T10:00:05Z",
      answer: "Amanhã.",
    } as unknown as RunConsultation;
    const msg = {
      id: "m-1",
      channelId: "ch-1",
      threadId: null,
      agentRunId: "run-ask",
      author: { type: "agent", id: "a-1" },
      body: "Resposta",
      createdAt: "2026-12-27T10:00:10Z",
    } as unknown as Message;
    qc.setQueryData(keys.messages("org-1", "ch-1"), [msg]);

    const consultEnv = buildConsultationsEnv("ch-1", [c1]);
    expect(consultEnv.byConsultedRunId.get("run-ans")).toBe(c1);
    expect(consultEnv.listedIds.has("cons-1")).toBe(true);

    const resolved = resolveRunConsults({
      orgId: "org-1",
      consultations: consultEnv,
      runId: "run-ask",
      where: msg,
      messageId: "m-1",
      consulted: [],
      reached: new Set(),
      qc,
    });
    expect(resolved.map((x) => x.id)).toEqual(["cons-1"]);

    // Already shown on a reach line -> excluded cleanly
    const filtered = resolveRunConsults({
      orgId: "org-1",
      consultations: consultEnv,
      runId: "run-ask",
      where: msg,
      messageId: "m-1",
      consulted: [],
      reached: new Set(["cons-1"]),
      qc,
    });
    expect(filtered).toEqual([]);
    qc.clear();
  });

  test("ChatScreen and ConsultationScreen provide MessageRowEnvProvider and MessageRow RowBody mounts zero query observers", () => {
    const chat = readMobile("src/features/chat/ChatScreen.tsx");
    const consult = readMobile("src/features/chat/ConsultationScreen.tsx");
    const row = readMobile("src/features/chat/MessageRow.tsx");

    expect(chat).toContain("<MessageRowEnvProvider");
    expect(consult).toContain("<MessageRowEnvProvider");

    const rowBodyStart = row.indexOf("function RowBody(");
    const rowBodyEnd = row.indexOf("export function withoutReviewLinks(");
    expect(rowBodyStart).toBeGreaterThan(-1);
    expect(rowBodyEnd).toBeGreaterThan(rowBodyStart);
    const rowBody = row.slice(rowBodyStart, rowBodyEnd);

    for (const hoistedHook of [
      "useDirectory(",
      "useMyHandle(",
      "useNamesComputers(",
      "useRoles(",
      "useRunConsults(",
      "useConsultations(",
      "useReactions(",
      "useToggleReaction(",
    ]) {
      expect(rowBody).not.toContain(hoistedHook);
    }
  });
});

describe("OfferCard dependency isolation & dead font cleanup", () => {
  test("OfferCard no longer imports @dougbot/client/lib/import/shared (excludes yaml)", () => {
    const offer = readMobile("src/features/ai/OfferCard.tsx");
    const imports = new Bun.Transpiler({ loader: "tsx" }).scanImports(offer);
    expect(imports.some((i) => i.path === "@dougbot/client/lib/import/shared")).toBe(false);
    expect(offer).toContain("const hostOf =");
  });

  test("orphan Doto and FunnelDisplay fonts are removed", () => {
    expect(existsSync(join(mobileRoot, "assets/fonts/Doto-Rond100-SemiBold.ttf"))).toBe(false);
    expect(existsSync(join(mobileRoot, "assets/fonts/FunnelDisplay-Light.ttf"))).toBe(false);
  });
});
