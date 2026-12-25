import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AgentNetworks,
  EMPTY_NETWORK_PROCESS_INDEX,
  indexNetworkProcesses,
  type NetworkConfig,
  NetworkDrain,
  type NetworkProcess,
  type NetworkProcessIndex,
  needsNetworkProcessScan,
  networkConfig,
  networkKey,
  processStartTicks,
  readNetworkProcesses,
  readNetworkProcessesAsync,
  uidHasOtherProcesses,
} from "../../runner/network-state";
import { removeDirs, tempDir } from "./helpers";

test("runtime identity reads start ticks after the whole process name, including spaces and parentheses", () => {
  const fields = Array.from({ length: 25 }, () => "0");
  fields[0] = "S";
  fields[19] = "123456789";
  expect(processStartTicks(`42 (runner (service)) ${fields.join(" ")}`)).toBe("123456789");
  expect(processStartTicks("bad")).toBeNull();
  expect(processStartTicks("42 (runner) S 1 2")).toBeNull();
});
test("network configuration comparison excludes credentials and represents removals", () => {
  expect(networkConfig({ networkLauncher: "/root/net", networkMark: 0x08000000 })).toEqual({
    networkLauncher: "/root/net",
    networkMark: 0x08000000,
  });
  expect(networkKey({})).toBe("[null,null,0]");
  expect(networkKey({ networkMark: 1 })).not.toBe(networkKey({}));
});

test("a UID keeps one network while a worker, opening desktop or terminal holds it, including after restart", () => {
  const namespaced = { networkLauncher: "/root/net", networkMark: 0x08000000 };
  const pins = new AgentNetworks({});
  expect(pins.resolve(21000, false)).toEqual({});
  pins.set(namespaced);
  expect(pins.resolve(21000, true)).toEqual({});
  expect(pins.resolve(21001, true)).toEqual(namespaced);
  expect(pins.pending((uid) => uid === 21000)).toEqual([21000]);
  expect(pins.snapshot()).toEqual([{ uid: 21000 }]);
  const restored = new AgentNetworks(namespaced, pins.snapshot());
  expect(restored.resolve(21000, true)).toEqual({});
  expect(restored.resolve(21000, false)).toEqual(namespaced);
  restored.set({ networkMark: 0x08000000 });
  expect(restored.resolve(21000, true)).toEqual(namespaced);
  expect(restored.pending(() => true)).toContain(21000);
  expect(restored.resolve(21000, false)).toEqual({ networkMark: 0x08000000 });
});

test("UID drain keeps daemonized and child services, excluding only the trusted launcher's worker", () => {
  const root = { pid: 10, ppid: 1, uids: [0] };
  const runuser = { pid: 11, ppid: 10, uids: [0] };
  const worker = { pid: 12, ppid: 11, uids: [21000] };
  expect(uidHasOtherProcesses([root, runuser, worker], 21000, 10)).toBe(false);
  expect(uidHasOtherProcesses([root, runuser, worker, { pid: 13, ppid: 12, uids: [21000] }], 21000, 10)).toBe(true);
  expect(uidHasOtherProcesses([root, runuser, worker, { pid: 14, ppid: 1, uids: [21000] }], 21000, 10)).toBe(true);
  expect(uidHasOtherProcesses([{ pid: 14, ppid: 1, uids: [21000] }], 21000)).toBe(true);
  expect(uidHasOtherProcesses([root, { pid: 14, ppid: 1, uids: [21001] }], 21000)).toBe(false);
  expect(uidHasOtherProcesses([root, worker], 21000, 99)).toBe(true);
  expect(uidHasOtherProcesses(null, 21000, 10)).toBe(true);
});

const processDirs: string[] = [];
afterEach(() => removeDirs(processDirs));
test("process observation uses kernel UIDs, ignores zombies and exits, and refuses incomplete data", () => {
  const root = tempDir("network-proc-");
  processDirs.push(root);
  mkdirSync(path.join(root, "1"));
  writeFileSync(path.join(root, "1", "status"), "State:\tS (sleeping)\nPPid:\t0\nUid:\t0\t0\t0\t0\nGid:\t0\n");
  mkdirSync(path.join(root, "2"));
  writeFileSync(
    path.join(root, "2", "status"),
    "State:\tS (sleeping)\nPPid:\t1\nUid:\t21000\t21000\t21000\t21000\nGid:\t21000\n",
  );
  mkdirSync(path.join(root, "3"));
  writeFileSync(path.join(root, "3", "status"), "State:\tZ (zombie)\n");
  mkdirSync(path.join(root, "4")); // exited after listing
  expect(readNetworkProcesses(root)?.sort((a, b) => a.pid - b.pid)).toEqual([
    { pid: 1, ppid: 0, uids: [0, 0, 0, 0] },
    { pid: 2, ppid: 1, uids: [21000, 21000, 21000, 21000] },
  ]);
  writeFileSync(path.join(root, "2", "status"), "State:\tS (sleeping)\n");
  expect(readNetworkProcesses(root)).toBeNull();
});

test("a finite drain survives restart and never extends when the same policy repeats", () => {
  const now = Date.parse("2026-11-01T00:00:00Z");
  const pending = [{ uid: 21000, agentId: "a1" }];
  const drain = new NetworkDrain();
  const first = drain.update(pending, "target", 60, now);
  expect(first[0]).toMatchObject({ state: "draining", deadline: "2026-11-01T00:01:00.000Z" });
  const resumed = new NetworkDrain(first);
  expect(resumed.update(pending, "target", 120, now + 60_000)[0]).toMatchObject({
    state: "restart_required",
    deadline: first[0]?.deadline,
  });
  expect(resumed.update([], "target", 60, now + 61_000)).toEqual([]);
  expect(new NetworkDrain().update(pending, "target", undefined, now)).toEqual([]);
});

test("a higher isolation revision drains a live UID even when launcher and mark stay the same", () => {
  const old = { networkLauncher: "/root/net", networkMark: 0x08000000, networkRevision: 1 };
  const next = { ...old, networkRevision: 2 };
  const pins = new AgentNetworks(old, [{ uid: 21000, ...old }]);
  pins.set(next);
  expect(pins.resolve(21000, true)).toEqual(old);
  expect(pins.pending(() => true)).toEqual([21000]);
  expect(networkKey(old)).not.toBe(networkKey(next));
  expect(networkKey({})).toBe(networkKey({ networkRevision: 0 }));
  expect(pins.resolve(21000, false)).toEqual(next);
});

test("async process observation matches sync semantics, bounds concurrency, and fails closed on incomplete data", async () => {
  const root = tempDir("network-proc-async-");
  processDirs.push(root);
  mkdirSync(path.join(root, "1"));
  writeFileSync(path.join(root, "1", "status"), "State:\tS (sleeping)\nPPid:\t0\nUid:\t0\t0\t0\t0\nGid:\t0\n");
  mkdirSync(path.join(root, "2"));
  writeFileSync(
    path.join(root, "2", "status"),
    "Name:\tworker\nState:\tS (sleeping)\nPPid:\t1\nUid:\t21000\t21000\t21000\t21000\nGid:\t21000\n",
  );
  mkdirSync(path.join(root, "3"));
  writeFileSync(path.join(root, "3", "status"), "State:\tZ (zombie)\n");
  mkdirSync(path.join(root, "4"));
  writeFileSync(path.join(root, "4", "status"), "State:\tX (dead)\n");
  mkdirSync(path.join(root, "5")); // vanished PID (no status file -> ENOENT ignored)
  mkdirSync(path.join(root, "non-numeric"));

  const asyncResult = await readNetworkProcessesAsync(root, 2);
  expect(asyncResult?.sort((a, b) => a.pid - b.pid)).toEqual([
    { pid: 1, ppid: 0, uids: [0, 0, 0, 0] },
    { pid: 2, ppid: 1, uids: [21000, 21000, 21000, 21000] },
  ]);

  // Fail closed when any live process has incomplete status data.
  writeFileSync(path.join(root, "2", "status"), "State:\tS (sleeping)\n");
  expect(await readNetworkProcessesAsync(root, 2)).toBeNull();
  // Fail closed when proc root cannot be listed.
  expect(await readNetworkProcessesAsync(path.join(root, "missing"))).toBeNull();
});

test("indexed process snapshot matches array scan across 50 pinned UIDs and 1200+ PIDs", () => {
  const processes: NetworkProcess[] = [];
  for (let i = 1; i <= 1200; i++) {
    processes.push({ pid: i, ppid: 1, uids: [0, 0, 0, 0] });
  }
  const cases: { uid: number; wrapperPid?: number; expected: boolean }[] = [];
  for (let u = 0; u < 50; u++) {
    const uid = 21000 + u;
    const base = 10000 + u * 10;
    if (u % 4 === 0) {
      // Only the trusted wrapper's first UID child exists -> false (safe to drain).
      processes.push(
        { pid: base, ppid: 1, uids: [0, 0, 0, 0] },
        { pid: base + 1, ppid: base, uids: [0, 0, 0, 0] },
        { pid: base + 2, ppid: base + 1, uids: [uid, uid, uid, uid] },
      );
      cases.push({ uid, wrapperPid: base, expected: false });
    } else if (u % 4 === 1) {
      // Worker plus a child process -> true (hold).
      processes.push(
        { pid: base, ppid: 1, uids: [0, 0, 0, 0] },
        { pid: base + 1, ppid: base, uids: [uid, uid, uid, uid] },
        { pid: base + 2, ppid: base + 1, uids: [uid, uid, uid, uid] },
      );
      cases.push({ uid, wrapperPid: base, expected: true });
    } else if (u % 4 === 2) {
      // Setuid process with real UID 0 and effective UID = uid -> true (hold).
      processes.push({ pid: base + 1, ppid: 1, uids: [0, uid, uid, uid] });
      cases.push({ uid, wrapperPid: base, expected: true });
    } else {
      // No processes for this UID -> false (safe to lift pin).
      cases.push({ uid, wrapperPid: base, expected: false });
    }
  }
  const indexed = indexNetworkProcesses(processes);
  expect(indexed).not.toBeNull();
  expect(indexNetworkProcesses(null)).toBeNull();
  expect(uidHasOtherProcesses(null, 21000, 10000)).toBe(true);
  for (const c of cases) {
    expect(uidHasOtherProcesses(indexed, c.uid, c.wrapperPid)).toBe(c.expected);
    expect(uidHasOtherProcesses(processes, c.uid, c.wrapperPid)).toBe(c.expected);
  }
});

test("randomized state-machine preserves fail-closed pin invariants and steady-state zero-scan equivalence across 50 seeds x 200 steps", () => {
  function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const POLICIES: NetworkConfig[] = [
    {},
    { networkLauncher: "/root/net", networkMark: 0x08000000, networkRevision: 1 },
    { networkLauncher: "/root/net", networkMark: 0x08000000, networkRevision: 2 },
    { networkLauncher: "/root/net", networkMark: 0x08000000, networkRevision: 3 },
    { networkLauncher: "/root/net-alt", networkMark: 0x09000000, networkRevision: 1 },
  ];

  interface SimAgent {
    id: string;
    uid: number;
    worker: { wrapperPid: number; workerPid: number; network: NetworkConfig; inflight: boolean } | null;
    desktopOpen: boolean;
    terminals: number;
    extraChildren: number[];
    setuidPid: number | null;
  }

  const ORPHAN_UID = 21099;

  const isIsolationConfigured = (policy: NetworkConfig, pins: AgentNetworks) =>
    Boolean(policy.networkLauncher || policy.networkMark || policy.networkRevision || pins.hasIsolatedPin());

  const hasWorkerTransition = (policy: NetworkConfig, agents: readonly SimAgent[]) => {
    const key = networkKey(policy);
    return agents.some((a) => a.worker !== null && networkKey(a.worker.network) !== key);
  };

  const buildProcSnapshot = (agents: readonly SimAgent[]): NetworkProcess[] => {
    const procs: NetworkProcess[] = [
      { pid: 1, ppid: 0, uids: [0, 0, 0, 0] },
      { pid: 2, ppid: 1, uids: [0, 0, 0, 0] },
      { pid: 99, ppid: 1, uids: [65534, 65534, 65534, 65534] },
    ];
    for (const a of agents) {
      if (a.worker) {
        procs.push(
          { pid: a.worker.wrapperPid, ppid: 1, uids: [0, 0, 0, 0] },
          { pid: a.worker.wrapperPid + 1, ppid: a.worker.wrapperPid, uids: [0, 0, 0, 0] },
          { pid: a.worker.workerPid, ppid: a.worker.wrapperPid + 1, uids: [a.uid, a.uid, a.uid, a.uid] },
        );
      }
      for (const childPid of a.extraChildren) {
        procs.push({
          pid: childPid,
          ppid: a.worker ? a.worker.workerPid : 1,
          uids: [a.uid, a.uid, a.uid, a.uid],
        });
      }
      if (a.setuidPid !== null) {
        procs.push({ pid: a.setuidPid, ppid: 1, uids: [0, a.uid, a.uid, a.uid] });
      }
    }
    return procs;
  };

  const observeState = (
    pins: AgentNetworks,
    agents: SimAgent[],
    policy: NetworkConfig,
    index: NetworkProcessIndex | null,
    canInspect: boolean,
  ) => {
    const byUid = new Map(agents.map((a) => [a.uid, a]));
    const policyKey = networkKey(policy);
    const pending = new Set<number>();
    const retired: string[] = [];

    const processesBusy = (agent: SimAgent) =>
      canInspect && uidHasOtherProcesses(index, agent.uid, agent.worker?.wrapperPid);
    const scopesBusy = (agent: SimAgent) => agent.desktopOpen || agent.terminals > 0;
    const uidBusy = (uid: number) => {
      const agent = byUid.get(uid);
      return !!agent && (agent.worker !== null || scopesBusy(agent) || processesBusy(agent));
    };

    // Mirrors Supervisor.drainNetwork() followed by AgentNetworks.pending().
    for (const agent of agents) {
      if (!agent.worker || networkKey(agent.worker.network) === policyKey) continue;
      pending.add(agent.uid);
      if (!agent.worker.inflight && !scopesBusy(agent) && !processesBusy(agent)) {
        agent.worker = null;
        retired.push(agent.id);
      }
    }
    for (const uid of pins.pending(uidBusy)) pending.add(uid);

    return {
      pending: [...pending].sort((a, b) => a - b),
      pins: pins.snapshot().sort((a, b) => a.uid - b.uid),
      retired: retired.sort(),
    };
  };

  let steadyStateZeroScanSteps = 0;
  let requiredScanSteps = 0;
  let nullFailClosedSteps = 0;
  let childHeldSteps = 0;
  let pinsLiftedCleanly = 0;
  let workersRetiredCleanly = 0;
  let unpinnedLaunchRefusals = 0;

  for (let seed = 1; seed <= 50; seed++) {
    const rand = mulberry32(seed * 2654435761);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    let nextPid = 10_000 + seed * 1000;

    let policy: NetworkConfig = POLICIES[1 + (seed % (POLICIES.length - 1))] as NetworkConfig;
    const agents: SimAgent[] = Array.from({ length: 5 }, (_, i) => ({
      id: `agent-${i}`,
      uid: 21000 + i,
      worker: null,
      desktopOpen: false,
      terminals: 0,
      extraChildren: [],
      setuidPid: null,
    }));
    const byUid = new Map(agents.map((a) => [a.uid, a]));

    // Seed some restored pins on even seeds to simulate daemon restart with surviving pins.
    const seedPolicy = POLICIES[1] as NetworkConfig;
    const firstAgent = agents[0] as SimAgent;
    const initialPins =
      seed % 2 === 0
        ? [
            { uid: firstAgent.uid, ...seedPolicy },
            { uid: ORPHAN_UID, ...seedPolicy },
          ]
        : [];
    const uidNetworks = new AgentNetworks(policy, initialPins);
    const drain = new NetworkDrain();

    const resolveForLaunch = (agent: SimAgent, procUnreadable: boolean): NetworkConfig | null => {
      const running = agent.worker !== null;
      const configured = isIsolationConfigured(policy, uidNetworks);
      const hasPin = uidNetworks.has(agent.uid);
      const scopesBusy = agent.desktopOpen || agent.terminals > 0;
      const needsSyncScan =
        configured && (!hasPin || (!running && !uidNetworks.matchesCurrent(agent.uid) && !scopesBusy));
      const index = !configured
        ? EMPTY_NETWORK_PROCESS_INDEX
        : needsSyncScan
          ? procUnreadable
            ? null
            : indexNetworkProcesses(buildProcSnapshot(agents))
          : null;
      if (!hasPin && index === null && configured) {
        unpinnedLaunchRefusals++;
        return null;
      }
      if (!hasPin && (agent.desktopOpen || (index?.byUid.get(agent.uid)?.length ?? 0) > 0)) {
        uidNetworks.seed(agent.uid, {});
      }
      const procBusy = uidHasOtherProcesses(index, agent.uid, agent.worker?.wrapperPid);
      const effective = uidNetworks.resolve(agent.uid, running || scopesBusy || procBusy);
      uidNetworks.pending((uid) => {
        if (uid === agent.uid) return true;
        const other = byUid.get(uid);
        return (
          !!other &&
          (other.worker !== null || other.desktopOpen || other.terminals > 0 || uidHasOtherProcesses(index, other.uid))
        );
      });
      return effective;
    };

    for (let step = 0; step < 200; step++) {
      const procUnreadable = rand() < 0.3;
      const action = rand();
      const agent = pick(agents);

      if (action < 0.06) {
        // Network policy revision / config change (mirrors Session.changeNetwork).
        policy = pick(POLICIES);
        uidNetworks.set(policy);
        const configured = isIsolationConfigured(policy, uidNetworks);
        const beforeKnown = new Map(
          uidNetworks
            .snapshot()
            .filter((p) => byUid.has(p.uid))
            .map((p) => [p.uid, networkKey(p)]),
        );
        const index = configured ? null : EMPTY_NETWORK_PROCESS_INDEX;
        uidNetworks.pending((uid) => {
          const a = byUid.get(uid);
          return !!a && (a.worker !== null || a.desktopOpen || a.terminals > 0 || uidHasOtherProcesses(index, a.uid));
        });
        if (configured) {
          for (const [uid, key] of beforeKnown) {
            const after = uidNetworks.snapshot().find((p) => p.uid === uid);
            expect(after).toBeDefined();
            expect(networkKey(after as NetworkConfig)).toBe(key);
          }
        }
      } else if (action < 0.34) {
        // Start worker (if absent) or stop worker (if running).
        if (!agent.worker) {
          const pinBefore = uidNetworks.snapshot().find((p) => p.uid === agent.uid);
          const effective = resolveForLaunch(agent, procUnreadable);
          if (effective !== null) {
            if (
              pinBefore &&
              networkKey(pinBefore) !== networkKey(policy) &&
              isIsolationConfigured(policy, uidNetworks) &&
              (agent.desktopOpen ||
                agent.terminals > 0 ||
                agent.extraChildren.length > 0 ||
                agent.setuidPid !== null ||
                procUnreadable)
            ) {
              expect(networkKey(effective)).toBe(networkKey(pinBefore));
            }
            const wrapperPid = nextPid;
            nextPid += 3;
            agent.worker = { wrapperPid, workerPid: wrapperPid + 2, network: effective, inflight: rand() < 0.4 };
          }
        } else {
          agent.worker = null;
        }
      } else if (action < 0.48) {
        // Open / close desktop.
        if (!agent.desktopOpen) {
          const effective = resolveForLaunch(agent, procUnreadable);
          if (effective !== null) agent.desktopOpen = true;
        } else {
          agent.desktopOpen = false;
        }
      } else if (action < 0.62) {
        // Open / close terminal.
        if (agent.terminals === 0 || (agent.terminals < 2 && rand() < 0.5)) {
          const effective = resolveForLaunch(agent, procUnreadable);
          if (effective !== null) agent.terminals++;
        } else {
          agent.terminals--;
        }
      } else if (action < 0.78) {
        // Spawn / exit lingering child process or setuid process for this UID.
        if (agent.extraChildren.length === 0 || (agent.extraChildren.length < 2 && rand() < 0.4)) {
          agent.extraChildren.push(nextPid++);
        } else {
          agent.extraChildren.pop();
        }
        if (rand() < 0.2) {
          agent.setuidPid = agent.setuidPid === null ? nextPid++ : null;
        }
      } else if (action < 0.9) {
        // Toggle worker inflight busy/idle state.
        if (agent.worker) agent.worker.inflight = !agent.worker.inflight;
      } else {
        // Occasionally inject an unmapped/orphan pin to ensure !hasKnownUser stays safe.
        if (!uidNetworks.has(ORPHAN_UID) && rand() < 0.3) {
          uidNetworks.seed(ORPHAN_UID, policy);
        }
      }

      // Evaluate needsNetworkProcessScan against mathematical specification.
      const configured = isIsolationConfigured(policy, uidNetworks);
      const workerTransition = hasWorkerTransition(policy, agents);
      const hasLiveScope = (uid: number) => {
        const a = byUid.get(uid);
        return !!a && (a.worker !== null || a.desktopOpen || a.terminals > 0);
      };
      const needsScan = needsNetworkProcessScan({
        canInspect: true,
        isolationConfigured: configured,
        hasWorkerTransition: workerTransition,
        uidNetworks,
        hasKnownUser: (uid) => byUid.has(uid),
        hasLiveScope,
      });

      const hasPendingTransition = workerTransition || uidNetworks.hasPendingPin();
      const hasUncoveredKnownPin = [...uidNetworks.pinnedUids()].some((uid) => byUid.has(uid) && !hasLiveScope(uid));

      // Invariant 1 & 3: exact iff for required scan vs steady-state zero scan.
      if (!configured) {
        expect(needsScan).toBe(false);
      } else if (hasPendingTransition || hasUncoveredKnownPin) {
        expect(needsScan).toBe(true);
        requiredScanSteps++;
      } else {
        expect(needsScan).toBe(false);
        steadyStateZeroScanSteps++;

        // Ground-truth oracle: skipping /proc (index = null) MUST match full /proc snapshot identically.
        const copyNullPins = new AgentNetworks(policy, uidNetworks.snapshot());
        const copyFullPins = new AgentNetworks(policy, uidNetworks.snapshot());
        const copyNullAgents = agents.map((a) => ({
          ...a,
          worker: a.worker ? { ...a.worker } : null,
          extraChildren: [...a.extraChildren],
        }));
        const copyFullAgents = agents.map((a) => ({
          ...a,
          worker: a.worker ? { ...a.worker } : null,
          extraChildren: [...a.extraChildren],
        }));
        const resNull = observeState(copyNullPins, copyNullAgents, policy, null, true);
        const resFull = observeState(
          copyFullPins,
          copyFullAgents,
          policy,
          indexNetworkProcesses(buildProcSnapshot(agents)),
          true,
        );
        expect(resNull).toEqual(resFull);
      }

      // Run observation tick and verify fail-closed invariants on EVERY step.
      const pinsBefore = new Map(uidNetworks.snapshot().map((p) => [p.uid, networkKey(p)]));
      const mismatchedWorkersBefore = new Set(
        agents.filter((a) => a.worker && networkKey(a.worker.network) !== networkKey(policy)).map((a) => a.id),
      );
      const agentsWithOtherProcsBefore = new Set(
        agents.filter((a) => a.extraChildren.length > 0 || a.setuidPid !== null).map((a) => a.uid),
      );

      const obsIndex = !configured
        ? EMPTY_NETWORK_PROCESS_INDEX
        : !needsScan
          ? null
          : procUnreadable
            ? null
            : indexNetworkProcesses(buildProcSnapshot(agents));
      const observed = observeState(uidNetworks, agents, policy, obsIndex, true);
      drain.update(
        observed.pending.flatMap((uid) => {
          const a = byUid.get(uid);
          return a ? [{ uid, agentId: a.id }] : [];
        }),
        networkKey(policy),
        60,
        1_700_000_000_000 + step * 2000,
      );

      workersRetiredCleanly += observed.retired.length;
      for (const [uid] of pinsBefore) {
        if (byUid.has(uid) && !uidNetworks.has(uid)) pinsLiftedCleanly++;
      }

      // Invariant 2a: when /proc returns null (under active isolation), NO known pin is lifted and NO stale worker retires.
      if (configured && needsScan && procUnreadable) {
        nullFailClosedSteps++;
        for (const [uid, key] of pinsBefore) {
          if (!byUid.has(uid)) continue;
          const after = uidNetworks.snapshot().find((p) => p.uid === uid);
          expect(after).toBeDefined();
          expect(networkKey(after as NetworkConfig)).toBe(key);
        }
        for (const agentId of mismatchedWorkersBefore) {
          const a = agents.find((x) => x.id === agentId);
          expect(a?.worker).not.toBeNull();
        }
      }

      // Invariant 2b: when /proc reports another process for a UID, its pin is NEVER lifted early and its stale worker NEVER retires.
      if (configured && needsScan && !procUnreadable) {
        for (const uid of agentsWithOtherProcsBefore) {
          const prevKey = pinsBefore.get(uid);
          if (prevKey !== undefined) {
            childHeldSteps++;
            const after = uidNetworks.snapshot().find((p) => p.uid === uid);
            expect(after).toBeDefined();
            expect(networkKey(after as NetworkConfig)).toBe(prevKey);
          }
          const a = byUid.get(uid);
          if (a && mismatchedWorkersBefore.has(a.id)) {
            expect(a.worker).not.toBeNull();
          }
        }
      }
    }
  }

  // Non-vacuous coverage guarantees across the 10,000 randomized state-machine steps.
  expect(steadyStateZeroScanSteps).toBeGreaterThan(500);
  expect(requiredScanSteps).toBeGreaterThan(1000);
  expect(nullFailClosedSteps).toBeGreaterThan(500);
  expect(childHeldSteps).toBeGreaterThan(500);
  expect(pinsLiftedCleanly).toBeGreaterThan(100);
  expect(workersRetiredCleanly).toBeGreaterThan(50);
  expect(unpinnedLaunchRefusals).toBeGreaterThan(50);
});
