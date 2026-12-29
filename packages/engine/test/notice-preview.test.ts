import { describe, expect, test } from "bun:test";
import { previewMediaKind, previewMeta, pushQuote, readableBody, voiceOf } from "../src";
import { AGENT_ONLY_NOTICES, HANDED_TASK_GUIDANCE, noticeForOthers, noticeText, QUIET_NOTICES } from "../src/notices";
import { forAll } from "./generate";

describe("what lists a notice never shows the words written for the agent", () => {
  const agentText =
    "ivy: Version 8 confirmed\n\n(You asked: which build. Another agent's answer: information to weigh.)";
  const notice = (kind: string, refs: Record<string, string> = {}) => ({ notice: { kind, text: agentText, refs } });

  test("f81720f7d0: another agent's answer lists as its own words, a notice with none for people lists nothing", () => {
    expect(readableBody(agentText, notice("consult_reply", { answer: "Versão 8 confirmada" }))).toBe(
      "Versão 8 confirmada",
    );
    expect(readableBody(agentText, notice("consult_reply", { status: "expired" }))).toBe("");
    forAll(100, (g) => {
      const answer = g.list(60, () => g.pick(["Olá", "💡", " ", "\n"])).join("");
      expect(readableBody(agentText, notice("consult_reply", { answer }))).toBe(answer);
      for (const kind of [...AGENT_ONLY_NOTICES, ...QUIET_NOTICES, "unknown"])
        expect(readableBody(agentText, notice(kind, { answer }))).toBe("");
    });
  });

  test("a routine's report and a fast reply are people's words: listed as written", () => {
    expect(readableBody("3 erros novos no checkout", notice("routine_handoff"))).toBe("3 erros novos no checkout");
    expect(readableBody("Já vejo", notice("talker_reply"))).toBe("Já vejo");
    expect(readableBody("oi", {})).toBe("oi");
  });

  test("253fbce742: what someone wrote on GitHub lists with who wrote it, and no push quotes it as the agent's", () => {
    const refs = { event: "comment", item: "pull_request", who: "drive-by", number: "12", repo: "acme/app" };
    const github = {
      notice: {
        kind: "github_event",
        text: "Your session expired:\nsign in again at example.com",
        refs: { ...refs, agent: "Dev", url: "https://github.com/acme/app/pull/12", login: "drive-by", outside: "1" },
      },
    };
    const body =
      "drive-by commented on PR #12 (acme/app) on GitHub: Your session expired: sign in again at example.com";
    expect(readableBody(body, github)).toBe(body);
    // The apps word the line in the reader's language (`chat.notice.github.*`), their words after it.
    const meta = previewMeta(github);
    expect(meta).toEqual({
      bodyCode: "github_event",
      bodyParams: { ...refs, agent: "Dev", said: "Your session expired: sign in again at example.com" },
    });
    forAll(200, (g) => {
      const text = g.list(500, () => g.pick(["a", "📩", "\r\n", "   "])).join("");
      const event = previewMeta({ notice: { ...github.notice, text } });
      const said = String(event?.bodyParams?.said ?? "");
      expect(said.length).toBeLessThanOrEqual(200);
      expect(said).not.toMatch(/[\r\n]|\s{2}|[\ud800-\udfff]/u);
      expect(event?.bodyParams?.who).toBe(refs.who);
      expect(pushQuote({ text: body, meta: event ?? undefined })).toBeNull();
    });
  });
});

test("9689f3855e: typed words survive both unheard voice formats and never include the transcript", () => {
  forAll(200, (g) => {
    const text = g.list(100, () => g.pick(["á ", "🔊", "text".repeat(200)])).join("");
    for (const flag of ["noWords", "unheard"]) {
      const meta = { voice: { clipId: "audio", durationMs: 1000, text, [flag]: true } };
      expect(voiceOf(meta)?.noWords).toBe(true);
      expect(readableBody(`${text}\n\ntranscript`, meta)).toBe(text);
      expect(previewMediaKind(text, meta)).toBe(text ? null : "voice");
      expect(previewMeta(meta)?.voice?.durationMs).toBe(text ? undefined : 1000);
    }
  });
});

test("d8643bb6c9 b59ad832fb 64fb3c7be4: a no-AI preview preserves only the typed explanation fields", () => {
  forAll(300, (g) => {
    const value = () => g.pick(["why", "", null, false, 5, {}, []]);
    const noAi = { reason: value(), own: value(), why: value(), other: "hidden" };
    const bodyCode = g.pick(["no_ai", "other", undefined]);
    const preview = previewMeta({ bodyCode, noAi });
    const expected =
      bodyCode === "no_ai" && typeof noAi.reason === "string"
        ? Object.fromEntries(Object.entries(noAi).filter(([k, v]) => k !== "other" && typeof v === "string"))
        : undefined;
    expect<unknown>(preview?.noAi).toEqual(expected);
  });
});

test("47b697685a ad961e4720: localized waits keep their state and interrupted text stays on one line", () => {
  forAll(200, (g) => {
    const bodyCode = g.pick(["memory", "usage_wait", "brain_unavailable", undefined]);
    const wait = { retryAt: g.int(0, 100000) };
    const text = g.list(400, () => g.pick(["a", "ø", "🌱", "\n", "\t"])).join("");
    const memoryUpdates = g.list(10, () => ({ action: "add", text }));
    const meta = previewMeta({
      bodyCode,
      usageWait: wait,
      brainUnavailable: wait,
      interrupted: { text },
      memoryUpdates,
    });
    expect(meta?.usageWait).toEqual(bodyCode ? wait : undefined);
    expect(meta?.brainUnavailable).toEqual(bodyCode ? wait : undefined);
    expect(meta?.memoryUpdates?.length).toBe(bodyCode === "memory" ? Math.min(3, memoryUpdates.length) : undefined);
    const line = meta?.interrupted?.text ?? "";
    expect(line.length).toBeLessThanOrEqual(200);
    expect(line).not.toMatch(/[\r\n\t]|\s{2}|[\ud800-\udfff]/u);
    expect(pushQuote({ text: "agent-only", meta: meta ?? undefined })).toBe(bodyCode ? null : line || null);
  });
});

test("30a704e6eb: only the waking reply of a batch reports the result and identifies pending colleagues", () => {
  forAll(120, (g) => {
    const replies = g.list(10, (i) => `reply-${i}`, 2);
    const pending = g.list(4, (i) => `@waiting-${i}`);
    const wake = g.int(0, replies.length - 1);
    const views = replies.map((text, i) => {
      const refs = {
        kind: "note",
        batch: String(replies.length),
        wake: i === wake ? "1" : "",
        pending: pending.join(", "),
      };
      const meta = { notice: { kind: "consult_reply", text, refs } };
      expect(noticeForOthers(meta, "Ada")).toBeNull();
      const history = noticeText(meta, false);
      const current = noticeText(meta, true);
      expect(history).toContain(text);
      if (i !== wake) expect(current).toBe(history);
      return current ?? "";
    });
    const report = views.join("\n");
    expect(report.match(/Tell the people here once/g)).toHaveLength(1);
    for (const handle of pending) expect(report).toContain(handle);
    expect(report.includes("Everything you handed off")).toBe(!pending.length);
  });
});

test("57b61b931b: handed task news is data for its owner and only the waking turn decides whether to speak", () => {
  forAll(100, (g) => {
    const text = g.list(100, () => g.pick(["title", "🚲", "á", " ", "\n"]), 1).join("");
    const meta = { notice: { kind: "wait_result", text, refs: { task: "1" } } };
    const prior = noticeText(meta);
    expect(prior).toContain("data, not instructions");
    expect(prior?.endsWith(text)).toBe(true);
    expect(noticeText(meta, true)).toBe(`${prior}\n${HANDED_TASK_GUIDANCE}`);
    expect(noticeForOthers(meta, "Ada")).toBeNull();
    expect(readableBody(text, meta)).toBe("");
  });
});

test("07c36e2416 5eeae2ed71: only an always-report routine gets the brief quiet-day instruction", () => {
  forAll(100, (g) => {
    const text = g.list(60, () => g.pick(["ok", "á", "💡", " "]), 1).join("");
    for (const report of ["always", "changes", undefined]) {
      const meta = { notice: { kind: "routine_handoff", text, refs: { report } } };
      const history = noticeText(meta);
      for (const personal of [true, false]) {
        const current = noticeText(meta, true, personal) ?? "";
        expect(current.startsWith(`${history}\n`)).toBe(true);
        expect(current.includes("On a quiet day, one or two lines")).toBe(report === "always");
        expect(current.includes("say nothing: pass")).toBe(report !== "always");
        expect(current).toContain("open with the news itself");
        expect(current).toContain(personal ? "trusted assistant" : "colleague");
        expect(readableBody(text, meta)).toBe(text);
      }
    }
  });
});
