import { beforeAll, describe, expect, test } from "bun:test";
import {
  alphaOf,
  avatarsPausedFor,
  blurs,
  type CoverLike,
  checkWindowStart,
  chromeFindings,
  coverMachine,
  DANGEROUS_HREFS,
  dangerIn,
  dragFindings,
  expectedSight,
  explore,
  FakeClock,
  filesIn,
  fixedTopBandFindings,
  inkFindings,
  keyframeFindings,
  type Machine,
  mediaTri,
  OVERLAY_NO_DRAG,
  opaqueBackground,
  parseStylesheet,
  type Result,
  resolveVars,
  Sheet,
  SIGHT_EVENTS,
  type SightEnv,
  selectorTri,
  sightEnvAfter,
  sightPauseFindings,
  specificity,
  subscriberMachine,
  usedVars,
  verifyAll,
} from "./verify-invariants";

test("filesIn skips a directory that isn't there, as a runner without Playwright has none", () => {
  expect(filesIn([".no-such-dir-for-the-invariants"], "*")).toEqual([]);
});

// ───────────────────────────── the search ─────────────────────────────

/** A counter that may go up by 1 or 3, broken at 7: the shortest way there is 3 + 3 + 1. */
const counter = (bad: number | null): Machine<number, number> => ({
  initial: [0],
  events: () => [1, 3],
  next: (s, e) => (s + e > 20 ? null : s + e),
  key: String,
  violation: (s) => (s === bad ? `reached ${bad}` : null),
  maxDepth: 10,
});

describe("explore", () => {
  test("finds a shortest counterexample", () => {
    const out = explore(counter(7));
    expect(out.trace?.events).toHaveLength(3);
    expect(out.trace?.events.reduce((a, b) => a + b, 0)).toBe(7);
    expect(out.trace?.why).toBe("reached 7");
  });

  test("proves over every reachable state when nothing breaks", () => {
    const out = explore(counter(null));
    expect(out.trace).toBeUndefined();
    expect(out.explored).toBe(21); // 0..20
  });

  test("is deterministic", () => {
    expect(explore(counter(7))).toEqual(explore(counter(7)));
  });
});

// ───────────────────────────── sight ─────────────────────────────

describe("sight reference", () => {
  const base: SightEnv = { docHidden: false, winHidden: false, focus: true, pointerIn: false, quiet: 0 };

  test("hidden wins over everything, then away, then idle", () => {
    expect(expectedSight({ ...base, winHidden: true })).toBe("hidden");
    expect(expectedSight({ ...base, docHidden: true, quiet: 2 })).toBe("hidden");
    expect(expectedSight({ ...base, focus: false })).toBe("away");
    expect(expectedSight({ ...base, focus: false, pointerIn: true, quiet: 2 })).toBe("idle");
    expect(expectedSight(base)).toBe("present");
  });

  test("input resets the quiet time, two halves make it idle", () => {
    const idle = sightEnvAfter(sightEnvAfter(base, "wait-half"), "wait-half");
    expect(idle.quiet).toBe(2);
    expect(sightEnvAfter(idle, "input").quiet).toBe(0);
    expect(SIGHT_EVENTS).toHaveLength(12);
  });

  test("a bot that keeps thinking while hidden is caught", () => {
    const buggy = (estado: string, s: string) => s !== "present" && !(estado === "pensando" && s === "hidden");
    expect(avatarsPausedFor("hidden", buggy, () => "still")).toContain("pensando");
    expect(avatarsPausedFor("away", buggy, () => "still")).toBeNull();
  });

  test("a pixel agent that reacts while away is caught", () => {
    const buggy = (_: string, on: { sight: string; reacting: boolean }) => (on.reacting ? "full" : "still");
    expect(avatarsPausedFor("away", () => true, buggy)).toContain("reacting=true");
  });
});

describe("sight subscribers", () => {
  test("an effect that subscribes without reading again misses a change before it", () => {
    const out = explore(subscriberMachine("effect-without-resync"));
    expect(out.trace?.events).toEqual(["copy", "away", "subscribe"]);
  });

  test("a module copy that starts as present misses a hidden window at load", () => {
    const out = explore(subscriberMachine("module-without-initial"));
    expect(out.trace?.events).toEqual(["copy", "subscribe"]);
    expect(out.trace?.start.actual).not.toBe("present");
  });

  test("reading the sight when subscribing, or each time, never goes stale", () => {
    expect(explore(subscriberMachine("resync")).trace).toBeUndefined();
    expect(explore(subscriberMachine("reads-each-time")).trace).toBeUndefined();
  });
});

// ───────────────────────────── the conversation's window ─────────────────────────────

/** The window's rule as it was: each focus could raise the start a previous one had lowered. */
const orderDependent = ({
  keys,
  limit,
  kept,
  focus = [],
}: {
  keys: readonly string[];
  limit: number;
  kept: string | null;
  focus?: readonly { index: number; before: number }[];
}) => {
  let start = Math.max(0, keys.length - limit);
  for (const f of focus) if (f.index >= 0 && f.index < start) start = Math.max(0, f.index - f.before);
  if (kept !== null) {
    const at = keys.indexOf(kept);
    if (at >= 0 && at < start) start = at;
  }
  return start;
};
const overflows = (length: number, start: number, limit: number) => length - start > limit;

describe("timeline window", () => {
  test("the old rule loses a focus's rows before it, depending on the order", () => {
    const out = checkWindowStart(orderDependent, overflows, 4, [0, 1, 2]);
    expect(out.violation).toBeDefined();
    // The page's own call: the linked message (8 rows before), then the "Novas" divider (4 before).
    const keys = Array.from({ length: 30 }, (_, i) => `r${i}`);
    const focus = [
      { index: 10, before: 8 },
      { index: 5, before: 4 },
    ];
    expect(orderDependent({ keys, limit: 10, kept: null, focus })).toBe(2);
    expect(orderDependent({ keys, limit: 10, kept: null, focus: [focus[1], focus[0]] as typeof focus })).toBe(1);
  });

  test("a start that runs forward on new rows is caught", () => {
    const runsForward = ({ keys, limit }: { keys: readonly string[]; limit: number }) =>
      Math.max(0, keys.length - limit);
    expect(checkWindowStart(runsForward, overflows, 3, [0]).violation).toContain("andou");
  });

  test("the rule in the app keeps every invariant", async () => {
    const { windowStart, windowOverflows } = await import("../apps/web/src/chat/timeline-window");
    expect(checkWindowStart(windowStart, windowOverflows, 6).violation).toBeUndefined();
    const keys = Array.from({ length: 30 }, (_, i) => `r${i}`);
    const focus = [
      { index: 10, before: 8 },
      { index: 5, before: 4 },
    ];
    expect(windowStart({ keys, limit: 10, kept: null, focus })).toBe(1);
    expect(windowStart({ keys, limit: 10, kept: null, focus: [{ index: 3, before: -5 }] })).toBe(3);
  });
});

// ───────────────────────────── agent_runs ─────────────────────────────

describe("run recovery", () => {
  test("a run that went in circles is not resumed by a dropped turn's mark", async () => {
    const { isRecoverableDropFailure } = await import("../packages/engine/src/work-recovery");
    const { STUCK_ERROR } = await import("../packages/engine/src/runs");
    for (const error of [STUCK_ERROR, "too_many_tool_calls"])
      for (const transcript of [{ interruptedTurn: { executed: [] } }, { lastBrainError: { reason: "brain_dropped" } }])
        expect(isRecoverableDropFailure({ status: "failed", error, transcript } as never, []).recoverable).toBeFalse();
    // A dropped turn with no verdict of its own is still resumed.
    expect(
      isRecoverableDropFailure(
        { status: "failed", error: null, transcript: { interruptedTurn: { executed: [] } } } as never,
        [],
      ).recoverable,
    ).toBeTrue();
  });
});

// ───────────────────────────── the desktop cover ─────────────────────────────

/** The cover's rules in small, with `guard` the fix: a `page_ready` before the covered load commits only counts. */
class SimCover implements CoverLike {
  since = false;
  fading = false;
  painted = false;
  awaiting = false;
  gen = 0;
  constructor(private readonly guard: boolean) {}
  show() {
    this.fading = false;
    this.gen++;
    this.since = true;
    if (this.guard) this.awaiting = true;
  }
  newDocument() {
    this.painted = false;
    this.awaiting = false;
  }
  pageReady() {
    this.painted = true;
    if (this.guard && this.awaiting) return;
    this.hide();
  }
  loadSettled() {
    this.awaiting = false;
    if (!this.painted || !this.since || this.fading) return;
    this.hide();
  }
  hide() {
    if (!this.since) return;
    const gen = this.gen;
    setTimeout(() => {
      if (gen !== this.gen) return;
      this.fading = true;
      setTimeout(() => {
        if (gen !== this.gen) return;
        this.since = false;
        this.fading = false;
      }, 100);
    }, 0);
  }
  covering() {
    return this.since;
  }
}

const simulated = (guard: boolean) => () => {
  const clock = new FakeClock().install();
  const cover = new SimCover(guard);
  return {
    cover,
    clock,
    inner: () => ({ fading: cover.fading, painted: cover.painted, awaiting: cover.awaiting }),
    dispose: () => clock.uninstall(),
  };
};

describe("cover", () => {
  test("lifting on the old page's page_ready leaves the next document blank", () => {
    const out = explore(coverMachine(simulated(false), { fifo: true, depth: 8 }));
    expect(out.trace?.why).toContain("em branco");
    expect(out.trace?.events).toContain("commit");
  });

  test("with the guard, the cover neither lifts over a blank page nor stays over a painted one", () => {
    expect(explore(coverMachine(simulated(true), { fifo: true, depth: 10 })).trace).toBeUndefined();
  });

  test("a message from a replaced document needs the main process to refuse it", () => {
    expect(explore(coverMachine(simulated(true), { fifo: false, depth: 8 })).trace).toBeDefined();
    expect(
      explore(coverMachine(simulated(true), { fifo: false, depth: 10, refusesOlderFrame: true })).trace,
    ).toBeUndefined();
  });

  test("the fake clock fires timers in order and restores the real one", () => {
    const real = globalThis.setTimeout;
    const clock = new FakeClock().install();
    const fired: number[] = [];
    setTimeout(() => fired.push(2), 20);
    setTimeout(() => fired.push(1), 10);
    clock.advance(15);
    expect(fired).toEqual([1]);
    expect(clock.delays()).toEqual([5]);
    clock.uninstall();
    expect(globalThis.setTimeout).toBe(real);
  });
});

// ───────────────────────────── CSS ─────────────────────────────

const desktop = { width: 1440, height: 900, coarse: false };
const phone = { width: 390, height: 900, coarse: true };

describe("CSS evaluation", () => {
  test("parses rules with their media, layers and keyframes", () => {
    const { rules, keyframes } = parseStylesheet(
      '@layer base{a{color:red}}@media (width<=760px){.x:before{content:"";backdrop-filter:blur(4px)!important}}@keyframes k{0%{opacity:0}to{opacity:1}}',
    );
    expect(rules).toHaveLength(2);
    expect(rules[0]?.layered).toBeTrue();
    expect(rules[1]?.media).toEqual(["(width<=760px)"]);
    expect(rules[1]?.decls[1]).toEqual({ prop: "backdrop-filter", value: "blur(4px)", important: true });
    expect(keyframes[0]?.name).toBe("k");
  });

  test("matches selectors three-valued and counts specificity", () => {
    const html = { tag: "html", classes: new Set<string>(), attrs: new Map([["data-shape", "lab"]]) };
    const page = { tag: "div", classes: new Set(["shell__pages"]), attrs: new Map() };
    expect(selectorTri('html[data-shape="lab"] .shell__pages', [html, page])).toBe(2);
    expect(selectorTri("html[data-shape=solid] .shell__pages", [html, page])).toBe(0);
    expect(selectorTri(".shell__pages:hover", [html, page])).toBe(1);
    expect(selectorTri(".shell__pages::before", [html, page], "before")).toBe(2);
    expect(selectorTri(".shell__pages:before", [html, page], null)).toBe(0);
    expect(selectorTri(":is(.sidebar,.shell__pages):not(.x)", [html, page])).toBe(2);
    expect(specificity("html[data-x] .a:is(.b,#c)::before")).toBe(1_000_000 + 2_000 + 2);
    expect(specificity(":where(.a) .b")).toBe(1_000);
  });

  test("evaluates media queries at a width", () => {
    expect(mediaTri("(width<=760px)", phone)).toBe(2);
    expect(mediaTri("(min-width:761px)", phone)).toBe(0);
    expect(mediaTri("(761px<=width<=1279px)", { ...desktop, width: 900 })).toBe(2);
    expect(mediaTri("(hover:hover) and (pointer:fine)", phone)).toBe(0);
    expect(mediaTri("not print", desktop)).toBe(2);
  });

  test("resolves custom properties and the ones actually read", () => {
    const vars = new Map([
      ["--on-ink", "#fff"],
      ["--a", "var(--b)"],
      ["--b", "#ffffff0b"],
    ]);
    expect(resolveVars("var(--on-ink,var(--bg))", vars)).toBe("#fff");
    expect(usedVars("var(--on-ink,var(--bg))", vars)).toEqual(["--on-ink"]);
    expect(usedVars("var(--nope,var(--a))", vars)).toEqual(["--a", "--b"]);
    expect(resolveVars("var(--nope)", vars)).toBeNull();
  });

  test("reads colors and backgrounds", () => {
    expect(alphaOf("#ffffff0b")).toBeCloseTo(0.043, 2);
    expect(alphaOf("rgb(0 0 0 / 50%)")).toBe(0.5);
    expect(alphaOf("transparent")).toBe(0);
    expect(opaqueBackground("linear-gradient(#101213, #101213) padding-box, url(x.png)")).toBeTrue();
    expect(opaqueBackground("linear-gradient(155deg, #ffffff18 0%, #ffffff08 38%)")).toBeFalse();
    expect(blurs("blur(0px)")).toBeFalse();
    expect(blurs("blur(40px) saturate(180%)")).toBeTrue();
  });
});

describe("CSS invariants on synthetic sheets", () => {
  test("a lab page whose ::before is turned off only on wide screens leaks its blur on phones", () => {
    const sheet = new Sheet(
      '[data-theme] .shell__pages:before{content:"";backdrop-filter:blur(40px)}@media (min-width:761px){html[data-shape=lab] .shell__pages:before{content:none}}',
    );
    const found = chromeFindings(sheet).findings.filter((f) => f.invariant === "lab-solid");
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((f) => f.config.includes("mobile"))).toBeTrue();
  });

  test("a panel and its layer both blurring is a double blur; a blur under its own opaque fill is hidden", () => {
    const sheet = new Sheet(
      '.sidebar{backdrop-filter:blur(10px)}.sidebar:before{content:"";backdrop-filter:blur(20px)}.ac-composer{background:#000;backdrop-filter:blur(4px)}',
    );
    const kinds = new Set(chromeFindings(sheet).findings.map((f) => f.invariant));
    expect(kinds.has("double")).toBeTrue();
    expect(kinds.has("hidden")).toBeTrue();
  });

  // f087c005d8, 0a3a6c9adc, 03b24a295f. Losing any one overlay in either stylesheet must be detected.
  test("each desktop overlay must be covered independently in the bundle and the injected rules", () => {
    const css = (except?: string) =>
      `html[data-desktop] :is(${OVERLAY_NO_DRAG.filter((s) => s !== except).join(",")}){-webkit-app-region:no-drag}`;
    for (const removed of OVERLAY_NO_DRAG) {
      for (const side of ["desktop.css", "DRAG_CSS"]) {
        const bundle = side === "desktop.css" ? css(removed) : css();
        const extra = side === "DRAG_CSS" ? css(removed) : css();
        expect(dragFindings(new Sheet(bundle), extra, { requireOverlays: true }).findings).toEqual([
          `${side} não marca ${removed} com no-drag`,
        ]);
      }
    }
  });

  // 03b24a295f. A zoomed window may sit between common breakpoints, including a one-pixel media range.
  test("fixed controls are detected at every integer desktop width, with 48px excluded from the drag band", () => {
    const ranges = Array.from({ length: 734 }, (_, i) => i + 548);
    const css = ranges.map((w) => `@media (width = ${w}px){.at-${w}{position:fixed;top:47px}}`).join("");
    const hits = fixedTopBandFindings(new Sheet(css)).findings;
    expect(hits.map((s) => s.split(" ")[0])).toEqual(ranges.slice(1, -1).map((w) => `.at-${w}`));
    for (const top of ["5vh", "5.99%", "47.99px", "6vh", "6%", "48px"]) {
      const expected = top.startsWith("5") || top.startsWith("47") ? 1 : 0;
      for (const rule of [`top:${top}`, `top:0;inset:${top} 0`, `inset:${top}!important;top:0`]) {
        expect(fixedTopBandFindings(new Sheet(`.control{position:fixed;${rule}}`)).findings.length, rule).toBe(
          expected,
        );
      }
    }
  });

  test("drag regions, keyframes and the pause of loops", () => {
    const overlayRule = `html[data-desktop] :is(${OVERLAY_NO_DRAG.join(",")}){-webkit-app-region:no-drag}`;
    const sheet = new Sheet(
      `html[data-desktop] [data-tauri-drag-region] button{-webkit-app-region:no-drag}${overlayRule}.bar{-webkit-app-region:drag}@keyframes shine{to{background-size:200% 100%}}html[data-sight=away] *,html[data-sight=away] :before,html[data-sight=away] :after,html[data-sight=hidden] *,html[data-sight=hidden] :before,html[data-sight=hidden] :after{animation-iteration-count:1!important}`,
    );
    expect(dragFindings(sheet).findings).toEqual([
      ".bar { -webkit-app-region: drag } fora de [data-tauri-drag-region]",
    ]);
    const onlyOverlays = new Sheet(overlayRule);
    expect(dragFindings(onlyOverlays, overlayRule, { requireOverlays: true }).findings).toEqual([]);
    const leakedControl = new Sheet("html[data-desktop] :is(button,.thread-panel){-webkit-app-region:no-drag}");
    expect(dragFindings(leakedControl).findings[0]).toContain("fora de [data-tauri-drag-region]");
    const missingOverlays = new Sheet(
      "html[data-desktop] :is(.thread-panel,[role=dialog]){-webkit-app-region:no-drag}",
    );
    expect(dragFindings(missingOverlays, "", { requireOverlays: true }).findings.length).toBe(
      OVERLAY_NO_DRAG.length - 2,
    );
    expect(keyframeFindings(sheet).findings[0]).toContain("shine");
    expect(sightPauseFindings(sheet).findings).toEqual([]);
    const overridden = new Sheet(".spin{animation:x 1s infinite!important}");
    expect(sightPauseFindings(overridden).findings.length).toBeGreaterThan(0);

    const fixedSheet = new Sheet(
      ".new-banner{position:fixed;top:8px}@media(max-width:900px){.zoom-drawer{position:fixed;top:0}}.safe-banner{position:fixed;top:8px;pointer-events:none}.thread-panel{position:fixed;top:10px}.low-bar{position:fixed;top:104px}",
    );
    expect(fixedTopBandFindings(fixedSheet).findings).toEqual([
      ".new-banner é position:fixed na faixa da titlebar (<48px) sem pointer-events:none nem cobertura no-drag",
      ".zoom-drawer é position:fixed na faixa da titlebar (<48px) sem pointer-events:none nem cobertura no-drag",
    ]);
  });

  test("text that reads a surface token is caught, a fallback never taken is not", () => {
    const sheet = new Sheet(
      ":root{--surface-raised:#ffffff0b;--on-ink:#fff}.x{color:var(--surface-raised)}.y{color:var(--on-ink,var(--bg))}",
    );
    const found = inkFindings(sheet).findings;
    expect(found.map((f) => f.rule.selectors[0])).toEqual([".x"]);
    expect(found[0]?.detail).toContain("alfa 0.04");
  });
});

// ───────────────────────────── security ─────────────────────────────

describe("security vectors", () => {
  test("sanitized markup that still loads or navigates is caught", () => {
    expect(dangerIn('<link rel="preconnect" href="https://evil.test">')).toBe("<link");
    expect(dangerIn('<meta http-equiv="refresh" content="0">')).toBe("<meta");
    expect(dangerIn('<b style="background:url(x)">x</b>')).toContain("style");
    expect(dangerIn("<b>label</b><form><button>x</button></form>")).toBeNull();
  });

  test("the vectors cover every dangerous scheme the task names", () => {
    const all = DANGEROUS_HREFS.join(" ").toLowerCase();
    for (const scheme of ["javascript:", "vbscript:", "data:text/html", "file:", "//evil"])
      expect(all).toContain(scheme);
  });
});

// ───────────────────────────── the real code ─────────────────────────────

// 01ff7afdbd. Even changing all the private fields must leave the same public card in a restricted run.
test("withholding an agent's instructions and goal is idempotent and preserves its public role", async () => {
  const { dougAgents } = await import("../packages/engine/src/doug-team");
  const { withoutWorkings } = await import("../packages/engine/src/workings");
  const team = dougAgents();
  expect(team.length).toBeGreaterThan(1);
  for (const { handle, name, role } of team) {
    const card = { handle, name, role, instructions: "", goal: null } as const;
    for (const { line, routines } of team) {
      const instructions = routines[0]?.prompt || line;
      const original = { ...card, instructions, goal: { goal: line, doneWhen: [instructions] } };
      const copy = structuredClone(original);
      const limited = withoutWorkings(original);
      expect(limited).toEqual(card);
      expect(withoutWorkings(limited)).toEqual(limited);
      expect(original).toEqual(copy);
    }
  }
});

// 01ff7afdbd, bf52020ee2. An author's playbook never belongs to the memory a restricted run may read.
test("playbook entries are private across all context kinds, scopes, authors and ownership states", async () => {
  const { schema } = await import("../packages/db/src");
  const { isPlaybook } = await import("../packages/engine/src/audience");
  const { isAgentsOwn } = await import("../packages/engine/src/workings");
  const scopes = ["thread", "channel", "org", "agent", "entity", "person"];
  for (const kind of schema.contextKindEnum.enumValues)
    for (const scopeType of scopes)
      for (const agentId of [null, "doug"])
        for (const createdByKind of ["person", "agent", "job"]) {
          const item = { kind, scopeType, agentId, createdByKind };
          const shared = !agentId || scopeType === "person";
          const writtenByAgent = createdByKind === "agent" && !!agentId;
          const playbook = writtenByAgent && scopeType === "agent" && ["note", "lesson"].includes(kind);
          expect([isPlaybook(item), isAgentsOwn(item)]).toEqual([playbook, !shared]);
        }
});

describe("the code as it is", () => {
  let results: Result[] = [];
  const verdict = (id: string) => results.find((r) => r.id === id)?.verdict;

  beforeAll(async () => {
    results = await verifyAll();
  }, 300_000);

  test("every check ran and is deterministic in its ids", () => {
    const ids = results.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of results) {
      expect(r.explored).toBeGreaterThan(0);
      if (r.verdict === "CONTRAEXEMPLO") expect(r.counterexample).toBeTruthy();
    }
  });

  test("state machines hold: sight, its subscribers, the window, runs and the cover", () => {
    for (const id of [
      "a.sight",
      "a.timeline-window",
      "a.xml-characters",
      "a.runs.enum",
      "a.runs.terminal",
      "a.runs.continue",
      "a.runs.reach",
      "a.runs.active",
      "a.runs.writes",
      "a.runs.initial",
      "a.runs.recovery",
      "a.runs.recovery-callers",
      "a.runs.recovery-stale-mark",
      "a.cover",
      "a.cover-cross-process",
    ])
      expect([id, verdict(id)]).toEqual([id, "PROVADO"]);
    const subscribers = results.filter((r) => r.id.startsWith("a.sight-sub:"));
    expect(subscribers.length).toBeGreaterThanOrEqual(6);
    for (const r of subscribers) expect([r.id, r.verdict]).toEqual([r.id, "PROVADO"]);
  });

  test("all inbox filters, transitions, replays and removals preserve the SQL view", () => {
    expect(results.find((r) => r.id === "a.notification-filters")).toMatchObject({
      verdict: "PROVADO",
      explored: 8 * 8 * 4 * 6,
    });
    expect(results.find((r) => r.id === "a.notification-order")).toMatchObject({
      verdict: "PROVADO",
      explored: 6 * 48 ** 2 * 3,
    });
  });

  test("CLI composition and submitted arguments cover every subset of three ordinary and reserved field names", () => {
    expect(results.find((r) => r.id === "a.tool-schema")).toMatchObject({ verdict: "PROVADO", explored: 3 * 27 ** 2 });
    expect(results.find((r) => r.id === "a.tool-arguments")).toMatchObject({ verdict: "PROVADO", explored: 27 * 8 });
  });

  test("every review refresh and account action respects the current restrictions", () => {
    expect(results.find((r) => r.id === "a.review-refresh")).toMatchObject({
      verdict: "PROVADO",
      explored: 4 * (4 + 2 + 2 + 3) * 2 * 5 * 2 * 2 * 4,
    });
    expect(results.find((r) => r.id === "c.connection-rights")).toMatchObject({
      verdict: "PROVADO",
      explored: 3 * 2 * 2 * 7,
    });
  });

  test("all stylesheet and chrome invariants hold", () => {
    for (const id of [
      "b.chrome-double",
      "b.chrome-hidden",
      "b.lab-solid",
      "b.drag",
      "b.drag-fixed",
      "b.keyframes",
      "b.ink",
      "b.sight-pause",
    ])
      expect([id, verdict(id)]).toEqual([id, "PROVADO"]);
  });

  // 45813dbadd, bf52020ee2. Listing an agent and talking to it do not confer edit or playbook rights.
  test("agent permissions hold for every combination of roles, grants, audience and editors", () => {
    const result = results.find((r) => r.id === "c.agent-rights");
    expect(result?.verdict).toBe("PROVADO");
    expect(result?.explored).toBe(3 * 3 * 4 ** 5 * 17);
  });

  test("channel exceptions compose for all three keys, including roles that disagree", () => {
    const result = results.find((r) => r.id === "c.channel-rights");
    expect(result?.verdict).toBe("PROVADO");
    expect(result?.explored).toBe((2 ** 3 + 2) * 3 ** (3 * 4));
  });

  test("Drive links cover every audience, with and without channel and thread ids", () => {
    expect(results.find((r) => r.id === "c.drive-links")).toMatchObject({ verdict: "PROVADO", explored: 68 });
  });

  test("Drive sharing covers every subset of two users and roles, everyone and missing settings", () => {
    expect(results.find((r) => r.id === "c.drive-sharing")).toMatchObject({ verdict: "PROVADO", explored: 18 * 4 });
  });

  test("link notices cover all drafts up to the five-link limit, including pending requests and retries", () => {
    const explored = [0, 1, 2, 3, 4, 5].reduce((sum, n) => sum + 6 ** n + 2 * (6 ** n - 5 ** n), 0);
    expect(results.find((r) => r.id === "c.link-receipts")).toMatchObject({ verdict: "PROVADO", explored });
  });

  test("plural fallback covers both contexts independently in every language", async () => {
    const { LOCALE_CODES } = await import("../packages/i18n/src/locale");
    expect(results.find((r) => r.id === "a.plural-fallbacks")).toMatchObject({
      verdict: "PROVADO",
      explored: LOCALE_CODES.length * 2 ** 12,
    });
  });

  test("each history up to ten rows and reaction stream up to five rows is covered", () => {
    const cases = (n: number, width: number, limits = false) =>
      Array.from({ length: n + 1 }, (_, i) => width ** i * (limits ? i + 2 : 1)).reduce((a, b) => a + b);
    expect(results.find((r) => r.id === "a.root-history")).toMatchObject({
      verdict: "PROVADO",
      explored: cases(10, 2, true),
    });
    expect(results.find((r) => r.id === "a.reaction-groups")).toMatchObject({
      verdict: "PROVADO",
      explored: cases(5, 9),
    });
  });

  test("each retry state is closed under every late event in the model", () => {
    expect(results.find((r) => r.id === "a.receipt-retry")).toMatchObject({
      verdict: "PROVADO",
      explored: 4 * 3 * 7 * 16,
    });
  });

  test("a shared thread covers all deadlines and confirmation subsets", () => {
    expect(results.find((r) => r.id === "a.reply-deadlines")).toMatchObject({
      verdict: "PROVADO",
      explored: 4 ** 3 * 2 ** 3,
    });
  });

  test("saved account and queue combinations on either side of snapshot expiry", () => {
    expect(results.find((r) => r.id === "a.snapshot-owner")).toMatchObject({
      verdict: "PROVADO",
      explored: 2 * 2 * 3 * 2 * 5 * 5,
    });
  });

  test("every channel and thread placement of two users' two local sends and their echoes", () => {
    expect(results.find((r) => r.id === "a.send-identity")).toMatchObject({ verdict: "PROVADO", explored: 3 ** 8 });
  });

  test("all editing positions, timestamps and pending flags up to five messages", () => {
    expect(results.find((r) => r.id === "a.message-edits")).toMatchObject({
      verdict: "PROVADO",
      explored: (4 * (8 ** 6 - 1)) / 7,
    });
  });

  test("security contracts hold", () => {
    for (const id of ["c.preload-count", "c.preload-invoke", "c.markdown", "c.mermaid"])
      expect([id, verdict(id)]).toEqual([id, "PROVADO"]);
  });
});
