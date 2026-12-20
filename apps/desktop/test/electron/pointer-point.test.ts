import { expect, test } from "bun:test";
import { needsMacReview, PointerPointReview } from "../../electron/main/pointer-point";

const target = { server: "https://personal.example", orgId: "org", agentId: "doug", channelId: "dm" };
const visible = () => true;
const label = 'Laptop · Editor · button "Aplicar"';
function scenario() {
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const message = { id: "card", createdAt, meta: { approvalId: "move" } };
  const body = { messages: [message] };
  const card = {
    id: "move",
    status: "pending",
    messageId: message.id,
    agentId: target.agentId,
    channelId: target.channelId,
    ownerUserId: "owner",
    canDecide: true,
    tool: "apps_act",
    scope: "desktop:use",
    createdAt,
    expiresAt: new Date(now + 600_000).toISOString(),
    runAt: null,
    routineId: null,
    title: `Move your mouse without clicking: ${label}`,
    params: { do: "point", ref: "@snapshot:e10", personalMachineId: "laptop" },
  };
  const writes: string[] = [];
  let reading: (() => void) | undefined;
  const review = new PointerPointReview(async (server, method, path, payload) => {
    expect(server).toBe(target.server);
    if (method === "POST") {
      writes.push(path);
      expect(payload).toBe("{}");
    } else {
      expect(path).toBe("/api/app/organizations/org/approvals/move");
      reading?.();
    }
    return { status: 200, body: JSON.stringify(card) };
  });
  review.bind(target, now);
  return {
    body,
    card,
    review,
    writes,
    now,
    onRead(callback: () => void) {
      reading = callback;
    },
  };
}

test("stopping automatic control cancels a decision during the final read", async () => {
  const { body, review, writes, onRead } = scenario();
  const shown = await review.inspect(target, body);
  if (!shown) throw new Error("Missing card");
  expect(shown.approvalId).toBe("move");
  onRead(() => review.cancelDecision());
  await expect(review.decide(shown.token, "approve", visible)).rejects.toThrow("point_expired");
  expect(writes).toEqual([]);
});

test("only a recent exact point can be shown and accepted once, never with a second decision", async () => {
  const { body, review, writes, now } = scenario();
  const card = await review.inspect(target, body);
  if (!card) throw new Error("No card");
  expect(card.label).toBe(label);
  expect(card.until).toBe(now + 120000);
  expect(await review.inspect(target, body)).toEqual(card);
  expect(writes).toHaveLength(0);
  await expect(review.decide("move", "approve", visible)).rejects.toThrow("point_expired");
  await expect(review.decide(card.token, true, visible)).rejects.toThrow("point_expired");
  let releases = 0;
  const release = () => {
    releases++;
  };
  const both = await Promise.allSettled([
    review.decide(card.token, "approve", visible, release),
    review.decide(card.token, "approve", visible, release),
  ]);
  expect(releases).toBe(1);
  expect(both.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
  expect(writes).toEqual(["/api/app/organizations/org/approvals/move/approve"]);
  expect(await review.inspect(target, body)).toBeUndefined();
});

test("a submitted action reports only a matching executed outcome and never returns tool or screen text", async () => {
  const { body, card, review } = scenario();
  const shown = await review.inspect(target, body);
  if (!shown) throw new Error("No card");
  const completed = {
    ...card,
    status: "approved",
    canDecide: false,
    decidedByUserId: "owner",
    executedAt: new Date().toISOString(),
    result: { ok: true, text: "private screen text" },
  };
  const payload = (changes = {}) => ({ ...body, cards: { approvals: [{ ...completed, ...changes }] } });
  expect(await review.outcome(target, payload())).toBeUndefined();
  await review.decide(shown.token, "approve", visible);
  for (const changes of [
    { status: "pending" },
    { id: "elsewhere" },
    { messageId: "different" },
    { decidedByUserId: "other" },
    { ownerUserId: "other" },
    { channelId: "other" },
    { agentId: "other" },
    { result: null },
    { executedAt: null },
    { executedAt: "invalid" },
    { result: { text: "ok" } },
    { params: { ...card.params, ref: "@other:e1" } },
    { params: { ...card.params, personalMachineId: "other" } },
    { params: { ...card.params, do: "click" } },
  ])
    expect(await review.outcome(target, payload(changes))).toBeUndefined();
  expect(await review.outcome({ ...target, server: "https://other.invalid" }, payload())).toBeUndefined();
  expect(await review.outcome(target, payload({ result: { ok: false, text: "failed" } }))).toEqual({
    token: shown.token,
    status: "unconfirmed",
  });
  expect(await review.outcome(target, payload({ result: { ok: true, notRunAfter: "previous" } }))).toEqual({
    token: shown.token,
    status: "unconfirmed",
  });
  expect(await review.outcome(target, payload())).toEqual({ token: shown.token, status: "sent" });
  review.clear();
  expect(await review.outcome(target, payload())).toBeUndefined();
});

test("a bundled approval skips the preview request but is re-read before dispatch", async () => {
  const { body, card, review, writes, onRead } = scenario();
  let reads = 0;
  onRead(() => reads++);
  const shown = await review.inspect(target, { ...body, cards: { approvals: [{ ...card }] } });
  expect(shown?.label).toBe(label);
  expect(reads).toBe(0);
  card.params.ref = "@other:e1";
  await expect(review.decide(shown?.token ?? "", "approve", visible)).rejects.toThrow("point_expired");
  expect(reads).toBe(1);
  expect(writes).toEqual([]);
});

test("bundled cards must match the message and cannot be supplied by its metadata", async () => {
  const { body, card, review, onRead } = scenario();
  let reads = 0;
  onRead(() => reads++);
  expect(await review.inspect(target, { ...body, cards: { approvals: [{ id: "other" }] } })).toBeDefined();
  expect(reads).toBe(1);
  expect(
    await review.inspect(target, { ...body, cards: { approvals: [{ ...card, messageId: "other" }] } }),
  ).toBeUndefined();
  expect(reads).toBe(1);
});

test("click and point tokens cannot cross, including after a server-side substitution", async () => {
  for (const decision of ["approve", "refuse"] as const) {
    const { card, body, review, writes } = scenario();
    const point = await review.inspect(target, body);
    await expect(review.decideClick(point?.token ?? "", decision, visible)).rejects.toThrow("point_expired");
    card.params.do = "click";
    card.title = `Click once: ${label}`;
    const button = await review.inspect(target, body);
    expect(button?.token).not.toBe(point?.token);
    expect(button?.click).toEqual({ computer: "Laptop", app: "Editor", button: "Aplicar" });
    await expect(review.decide(button?.token ?? "", decision, visible)).rejects.toThrow("point_expired");
    expect(writes).toEqual([]);
    let releases = 0;
    await review.decideClick(button?.token ?? "", decision, visible, () => releases++);
    expect(releases).toBe(decision === "approve" ? 1 : 0);
    await expect(review.decideClick(button?.token ?? "", decision, visible)).rejects.toThrow("point_expired");
    expect(writes).toEqual([`/api/app/organizations/org/approvals/move/${decision}`]);
  }
  for (const change of ["point", "title", "ref", "machine", "owner", "hide"]) {
    const { card, body, review, writes } = scenario();
    card.params.do = "click";
    card.title = `Click once: ${label}`;
    const button = await review.inspect(target, body);
    if (change === "point") {
      card.params.do = "point";
      card.title = `Move your mouse without clicking: ${label}`;
    }
    if (change === "title") card.title = card.title.replace("Aplicar", "Cancelar");
    if (change === "machine") card.params.personalMachineId = "elsewhere";
    if (change === "ref") card.params.ref = "@snapshot:e20";
    if (change === "owner") card.ownerUserId = "another";
    await expect(review.decideClick(button?.token ?? "", "approve", () => change !== "hide")).rejects.toThrow(
      "point_expired",
    );
    expect(writes).toHaveLength(0);
  }
});

test("a click needs a complete, unambiguous button label with no extra commands", async () => {
  for (const name of [
    'button ""',
    'button "A" · button "B"',
    'link "Apply"',
    'button "Apply\u202e"',
    'button "A" extra',
    'button "   "',
  ]) {
    const { card, body, review } = scenario();
    card.params.do = "click";
    card.title = `Click once: Laptop · Editor · ${name}`;
    expect(await review.inspect(target, body)).toBeUndefined();
  }
});

test("refusing the displayed action never approves", async () => {
  const { body, review, writes } = scenario();
  const prompt = await review.inspect(target, body);
  await review.decide(prompt?.token ?? "", "refuse", visible, () => {
    throw new Error("unexpected release");
  });
  expect(writes).toEqual(["/api/app/organizations/org/approvals/move/refuse"]);
});

test("a forged message, click, inactive or different conversation cannot offer a point", async () => {
  for (const change of [
    { tool: "desktop_do" },
    { scope: "other" },
    { status: "approved" },
    { ownerUserId: null },
    { canDecide: false },
    { channelId: "another" },
    { agentId: "other" },
    { messageId: "not-card" },
    { routineId: "routine" },
    { runAt: "later" },
    { expiresAt: new Date(0).toISOString() },
    { createdAt: "invalid" },
    { title: "Click instead" },
    { params: { do: "click", ref: "@snapshot:e10", personalMachineId: "laptop" } },
    { params: { do: "point", ref: "@snapshot:e10", personalMachineId: "laptop", text: "send" } },
  ]) {
    const { card, review, body } = scenario();
    Object.assign(card, change);
    expect(await review.inspect(target, body)).toBeUndefined();
  }
  const { review, body, now } = scenario();
  expect(await review.inspect({ ...target, server: "elsewhere" }, body)).toBeUndefined();
  review.bind(target, now + 1);
  expect(await review.inspect(target, body)).toBeUndefined();
});

test("the last check blocks changes of owner, machine, title, reference, visibility or session", async () => {
  for (const change of ["owner", "machine", "label", "ref", "hide", "clear"]) {
    const { card, body, review, onRead, writes } = scenario();
    const point = await review.inspect(target, body);
    expect(point).toBeDefined();
    let open = true;
    onRead(() => {
      if (change === "owner") card.ownerUserId = "other";
      if (change === "machine") card.params.personalMachineId = "another";
      if (change === "label") card.title = card.title.replace("Aplicar", "Cancelar");
      if (change === "ref") card.params.ref = "@snapshot:e11";
      if (change === "hide") open = false;
      if (change === "clear") review.clear();
    });
    const release = () => {
      throw new Error("unexpected release");
    };
    await expect(review.decide(point?.token ?? "", "approve", () => open, release)).rejects.toThrow("point_expired");
    expect(writes).toHaveLength(0);
  }
});

test("a versioned point uses one conditional write, without retries on conflict or after cancellation", async () => {
  for (const result of ["ok", "cancel", "stale"]) {
    const { card, body, now } = scenario();
    const pointVersion = "a".repeat(64);
    const writes: string[] = [];
    const review = new PointerPointReview(async (_server, method, path, payload, beforeSend) => {
      expect(method).toBe("POST");
      expect(path).toBe("/api/app/organizations/org/approvals/move/approve-point");
      expect(JSON.parse(payload ?? "")).toEqual({ pointVersion });
      if (result === "cancel") review.cancelDecision();
      beforeSend?.();
      writes.push(path);
      return { status: result === "stale" ? 409 : 200, body: "{}" };
    });
    review.bind(target, now);
    const shown = await review.inspect(target, { ...body, cards: { approvals: [{ ...card, pointVersion }] } });
    expect(shown).not.toHaveProperty("pointVersion");
    const decide = () => review.decide(shown?.token ?? "", "approve", visible);
    if (result === "ok") await decide();
    else await expect(decide()).rejects.toThrow(result === "cancel" ? "point_expired" : "point_unconfirmed");
    await expect(decide()).rejects.toThrow("point_expired");
    expect(writes).toHaveLength(result === "cancel" ? 0 : 1);
  }
});

test("the approvals page covers both the panel and voice session, including the first millisecond", () => {
  const { review, now } = scenario();
  expect(review.pageSince(new Date(now + 500).toISOString())).toBe(now);
  expect(review.pageSince(new Date(now - 500).toISOString())).toBe(now - 500);
  expect(review.pageSince("invalid")).toBeUndefined();
  review.clear();
  expect(review.pageSince(new Date(now).toISOString())).toBeUndefined();
});

test("a click uses only its own conditional route and never falls back after a stale card", async () => {
  const { card, body, now } = scenario();
  const clickVersion = "b".repeat(64);
  const review = new PointerPointReview(async (_server, method, path, payload, beforeSend) => {
    expect(method).toBe("POST");
    expect(path).toBe("/api/app/organizations/org/approvals/move/approve-click");
    expect(JSON.parse(payload ?? "")).toEqual({ clickVersion });
    beforeSend?.();
    return { status: 409, body: "{}" };
  });
  review.bind(target, now);
  card.title = `Click once: ${label}`;
  card.params.do = "click";
  const shown = await review.inspect(target, { ...body, cards: { approvals: [{ ...card, clickVersion }] } });
  expect(shown?.click?.button).toBe("Aplicar");
  await expect(review.decideClick(shown?.token ?? "", "approve", visible)).rejects.toThrow("point_unconfirmed");
  await expect(review.decideClick(shown?.token ?? "", "approve", visible)).rejects.toThrow("point_expired");
});

test("a Mac plan can surface a link to the full review but never an automatic decision", async () => {
  const { card, body, now, review } = scenario();
  const plan = { ...card, tool: "desktop_do", params: { personalMachineId: "laptop", steps: [] } };
  const payload = (changes = {}) => ({ ...body, cards: { approvals: [{ ...plan, ...changes }] } });
  const show = (changes = {}) => needsMacReview(payload(changes), "dm", "doug", "laptop", now);
  expect(show()).toBe(true);
  expect(await review.inspect(target, payload())).toBeUndefined();
  for (const changes of [
    { channelId: "other" },
    { agentId: "other" },
    { canDecide: false },
    { status: "approved" },
    { params: { personalMachineId: "other" } },
    { expiresAt: new Date(now - 1).toISOString() },
  ])
    expect(show(changes)).toBe(false);
  expect(needsMacReview(payload(), "dm", "doug", "laptop", now + 1)).toBe(false);
});
