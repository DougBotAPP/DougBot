import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { keys } from "../src/api/keys";
import type { ComputerSetup } from "../src/api/types";
import {
  computerEdition,
  computerName,
  computerNameOf,
  GIVEN_COMPUTER_NAMES,
  promisesEmail,
  setupEta,
  setupNoticeTitleKey,
  setupPending,
  setupView,
  statusRestatesChip,
} from "../src/lib/computer";
import { namesComputers } from "../src/lib/machines";
import { applyMachineEvent } from "../src/realtime/machines";

test("752bf9dccb, 5d0b780f0e, 7a35646f9c: countdown and email depend on server seconds and the current phase", () => {
  for (const state of [null, "preparing", "waiting", "problem", "ready"] as const)
    for (const step of [null, "starting", "installing", "connecting"] as const)
      for (const secondsLeft of [null, 0, 1, 59, 60, 61, 120, 121])
        for (const secondsWaited of [null, 0, 59, 60, 61])
          for (const notifyByEmail of [false, true]) {
            const setup = { mode: "external", state, step, secondsLeft, secondsWaited, notifyByEmail } as ComputerSetup;
            const start = 123456;
            const view = setupView(setup, start);
            if (!view) throw Error("missing external setup");
            const preparing = state === "preparing";
            const blocked = state === "problem" || state === "waiting";
            expect(setupPending(view)).toBe(preparing || blocked);
            for (const delta of [-1000, 0, 1, 999, 1000, 60000, 120000, 121000]) {
              const elapsed = Math.max(0, delta);
              const email =
                blocked ||
                (preparing &&
                  ((secondsLeft ?? 0) > 60 || (secondsWaited !== null && secondsWaited * 1000 + elapsed > 60000)));
              expect(promisesEmail(view, start + delta)).toBe(notifyByEmail && email);
              const left = (secondsLeft ?? 0) * 1000 - elapsed;
              const expected: ReturnType<typeof setupEta> =
                !preparing || secondsLeft === null
                  ? null
                  : left <= 0
                    ? { kind: "late" }
                    : step === "connecting"
                      ? { kind: "almost" }
                      : left < 60000
                        ? { kind: "underMinute" }
                        : { kind: "minutes", count: Math.ceil(left / 60000) };
              expect(setupEta(view, start + delta)).toEqual(expected);
            }
          }
});

test("437cc9bac7: pause and resume with simultaneous access changes refresh brains and accounts once", () => {
  for (const paused of [true, false])
    for (const access of [true, undefined, null])
      for (const type of ["machine.updated", "machine.state", "machine.access"]) {
        const qc = new QueryClient();
        const reads = [keys.agentBrain("o", "a"), [...keys.agentBrain("o", "b"), "extra"], keys.aiAccounts("o")];
        const skip = [keys.agentDetail("o", "a"), keys.agentBrain("p", "a"), keys.aiAccounts("p")];
        for (const key of [...reads, ...skip]) qc.setQueryData(key, []);
        const cache = qc.getQueryCache();
        const calls = new Map();
        for (const q of cache.getAll()) {
          const invalidate = q.invalidate.bind(q);
          q.invalidate = () => {
            calls.set(q.queryKey, (calls.get(q.queryKey) ?? 0) + 1);
            invalidate();
          };
        }
        const event = { type, machineId: "m", paused: { paused }, access };
        applyMachineEvent(qc, "o", event);
        for (const key of reads) expect(calls.get(key)).toBe(1);
        for (const key of skip) expect(calls.has(key)).toBe(false);
        qc.clear();
      }
});

test("02b5df3960: only the target managed computer can display network transition and egress data", () => {
  for (const kind of ["managed", "host", "personal"])
    for (const state of ["draining", "restart_required", "invalid"])
      for (const agents of [["a"], [3]]) {
        const qc = new QueryClient();
        const machines = [
          { id: "a", kind },
          { id: "b", kind },
        ];
        const at = "2026-01-01T00:00:00Z";
        const networkTransition = { state, agents, deadline: at };
        const egress = { at, ip: "192.0.2.1" };
        const event = { type: "machine.updated", machineId: "a", networkTransition, egress };
        qc.setQueryData(keys.machines("o"), machines);
        applyMachineEvent(qc, "o", event);
        const transition = state !== "invalid" && typeof agents[0] === "string" ? { networkTransition } : {};
        const patch = kind === "managed" ? { egress, ...transition } : { networkTransition: null, egress: null };
        expect(qc.getQueryData(keys.machines("o"))).toEqual([{ ...machines[0], ...patch }, machines[1]]);
        qc.clear();
      }
});

test("4bb03c5f83, be5ba22eca: the waiting notice only names the computer, and redundant status chips are identified", () => {
  for (const state of [null, "preparing", "waiting", "problem", "ready"] as const)
    for (const step of [null, "reserving", "starting", "installing", "connecting"] as const) {
      const view = setupView({ mode: "external", state, step } as ComputerSetup);
      if (!view) throw Error("missing setup");
      expect(setupNoticeTitleKey(view)).toBe(
        state === "waiting" ? "computerSetup.title" : "computerSetup.notice.title",
      );
      expect(statusRestatesChip(view)).toBe(state === "waiting" || (state === "preparing" && step === null));
    }
});

test("03e5b192ac, 60906822f9: default managed names follow the reader's language and mode, custom names survive", () => {
  const t = ((key: string) => key) as unknown as TFunction;
  for (const org of ["Acme", "A $& B", "{{org}}", "João"])
    for (const personal of [true, false]) {
      for (const template of [...GIVEN_COMPUTER_NAMES.personal, ...GIVEN_COMPUTER_NAMES.team]) {
        const name = template.split("{{org}}").join(org);
        const expected = personal ? "computerSetup.titlePersonal" : "computerSetup.title";
        expect(computerName(t, org, { kind: "managed", name }, personal)).toBe(expected);
        expect(computerNameOf(t, org, name, personal)).toBe(expected);
        expect(computerNameOf(t, org, `custom ${name}`, personal)).toBe(`custom ${name}`);
      }
    }
});

test("13322bb6e0, 495bb0d15b: early edition yields to setup, computer labels require a choice", () => {
  for (const early of [undefined, false, true]) {
    expect(computerEdition(null, early)).toBe(early === undefined ? null : early ? "cloud" : "selfhost");
    for (const mode of ["external", "pair"])
      expect(computerEdition({ mode } as ComputerSetup, early)).toBe(mode === "pair" ? "selfhost" : "cloud");
  }
  for (const size of [0, 1, 2, 3, 100]) expect(namesComputers(Array(size))).toBe(size >= 2);
  expect(namesComputers(undefined)).toBe(false);
});
