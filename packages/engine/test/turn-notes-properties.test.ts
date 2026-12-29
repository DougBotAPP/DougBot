import { expect, test } from "bun:test";
import { type ContentBlock, laidOut, type ModelMessage, textOf } from "@dougbot/providers";
import { codeStart, computerPrompt, type Message, namedRepo, toTurns } from "../src";
import { type ContextBlock, isNoReply, restatesReaction, turnNotes } from "../src/context";
import { prefixCheck, prefixHashes } from "../src/prompt-prefix";

function prepare(system: ContextBlock[], messages: ModelMessage[], at: number) {
  const request = { messages, ...turnNotes(system, at, messages), model: "gemini-3.5-flash-lite", maxTokens: 4096 };
  return { sent: laidOut(request).messages, hashes: prefixHashes(request), note: request.notes?.text };
}

test("7d1bbfa8d6 b22fa57759: continuing the same request never rewrites the notes after its trigger", () => {
  for (const prior of [0, 1, 2, 3, 5]) {
    const history = Array.from(
      { length: prior },
      (_, i): ModelMessage => ({ role: i % 2 ? "user" : "assistant", content: "ok" }),
    );
    for (const length of [20, 299, 301, 1900, 2001]) {
      for (const mark of ["", "[Ana]: Antes\n\n(current message) "]) {
        for (const requestLast of [true, false]) {
          for (const padding of [0, 4001]) {
            const blocks = [{ turn: true, requestLast, text: `# Notes\n${"n".repeat(padding)}` }];
            const messages: ModelMessage[] = [
              ...history,
              { role: "user", content: `${mark}[Ana]: ${"a".repeat(length)}` },
            ];
            const initial = prepare(blocks, messages, prior);
            for (const n of [1, 2, 3]) {
              const id = `tool${n}`;
              messages.push(
                { role: "assistant", content: [{ type: "tool_use", id, name: "web_fetch", input: {} }] },
                { role: "user", content: [{ type: "tool_result", toolUseId: id, content: "excerpt" }] },
              );
              const current = prepare(blocks, messages, prior);
              expect(current.note).toBe(initial.note);
              expect(prefixCheck(current.hashes, initial.hashes).changed).toEqual([]);
              expect(current.sent.slice(0, prior + 1)).toEqual(initial.sent);
              expect(current.sent.slice(prior + 1)).toEqual(messages.slice(prior + 1));
            }
          }
        }
      }
    }
  }
});

test("f35b149a62: edits at the trigger still refresh the reminder, later human input stays in place", () => {
  for (const marked of [false, true]) {
    for (const requestLast of [false, true]) {
      for (const size of [0, 4001]) {
        const blocks = [{ turn: true, requestLast, text: `# Notes\n${"n".repeat(size)}` }];
        const text = `${marked ? "[Ana]: Anterior\n\n(current message) " : ""}[Ana]: Prazo?`;
        const previous = prepare(blocks, [{ role: "user", content: text }], 0);
        const first: ModelMessage = {
          role: "user",
          content: [
            { type: "text", text },
            { type: "text", text: "[Ana]: E o custo?" },
          ],
        };
        const messages: ModelMessage[] = [
          first,
          { role: "assistant", content: "Conferindo." },
          { role: "user", content: "[Ana]: Use só dezembro." },
        ];
        const result = prepare(blocks, messages, 0);
        expect(prefixCheck(result.hashes, previous.hashes).changed).toEqual(["first"]);
        expect(textOf(result.sent[0]?.content ?? "")).toContain("E o custo?");
        if (marked || size) expect(result.note).toContain("E o custo?");
        expect(result.note).not.toContain("Use só dezembro.");
        expect(result.sent.at(-1)).toEqual(messages.at(-1));
        messages.push({ role: "assistant", content: "x".repeat(4200) });
        expect(prepare(blocks, messages, 0).note).toBe(result.note);
      }
    }
  }
});

test("e7603185dc 6c7873d3f8: only a complete final silence marker can hide a multiline explanation", () => {
  const marks = ["", "*", "`", "**", "`**`"];
  for (const prefix of ["", "Feito.\n", "👍\r\n", "NO_REPLY\n".repeat(100)])
    for (const left of marks)
      for (const right of marks)
        for (const trailing of ["", " ", "\n\n", "\r\n\t", "\u00a0"]) {
          for (const word of ["NO_REPLY", "NO_REPLY.", "NO_REPLY..", "no_reply", "NO_REPLY agora", "NO_REPLY\nFeito"]) {
            const reply = `${prefix}  ${left}${word}${right}${trailing}`;
            const silent = word === "NO_REPLY" || word === "NO_REPLY.";
            expect(isNoReply(reply)).toBe(silent);
            expect(restatesReaction(reply)).toBe(silent);
          }
        }
  for (const emoji of ["👍", "👍🏽", "❤️", "🙌!", "✅ ✅"]) {
    expect(restatesReaction(emoji)).toBe(true);
    for (const extra of ["42", "feito", "承認済み"]) expect(restatesReaction(`${emoji} ${extra}`)).toBe(false);
  }
});

test("d3878a85e6 only the trigger's structural mark moves into the notes, even with repeated text blocks", () => {
  const marker = "(current message) ";
  const system = [{ turn: true, text: "# Here" }];
  for (const prefix of ["", "earlier text\n\n", "[Ana]: I wrote (current message) here\n\n"]) {
    const line = "[Bob]: question";
    const text = prefix + marker + line;
    const blocks = [
      { type: "opaque" as const, provider: "test", data: {} },
      { type: "text" as const, text, cache: true },
      { type: "text" as const, text },
    ] satisfies [ContentBlock, ContentBlock, ContentBlock];
    const result = turnNotes(system, 0, [{ role: "user", content: blocks }]);
    expect(result.messages?.[0]?.content).toEqual([blocks[0], { ...blocks[1], text: prefix + line }, blocks[2]]);
    expect(result.notes?.text).toContain(marker + line);
    expect(blocks[1].text).toBe(text);
  }
  for (const body of ["I wrote (current message) yesterday", "[Ana]: literal (current message) [Bob]: hello"]) {
    const result = turnNotes(system, 0, [{ role: "user", content: body }]);
    expect(result.messages).toBeUndefined();
  }
});

test("b22fa57759 history before a trigger is unnecessary once four messages already require the reminder", () => {
  for (const count of [3, 10, 1000]) {
    let reads = 0;
    const messages: ModelMessage[] = Array.from({ length: count }, () => ({
      role: "user",
      get content() {
        reads++;
        return "old";
      },
    }));
    messages.push({ role: "user", content: "Now" });
    const system: ContextBlock[] = [{ turn: true, text: "# Facts" }];
    const note = turnNotes(system, count, messages);
    expect(note.notes?.text).toEndWith("## Current request, again\nNow");
    expect(reads).toBe(0);
  }
});

test("c73a88225e c87f1ba055 first, resumed and handed-off sessions retain the trigger and its attachments once", () => {
  for (const resume of [true, false])
    for (const handoff of ["", "Brief"])
      for (const n of [0, 1, 7, 32]) {
        const part = '[Ana]: (replying to Bob: "before")\nquestion\n(attached files: "one")';
        const turn = {
          runId: "run",
          orgId: "org",
          agentId: "agent",
          channelId: "room",
          threadRootId: null,
          system: "",
          tools: [],
          trigger: "question",
          session: { id: "session", machineId: "machine", cwd: "", resume },
          handoff,
          messages: [
            { role: "user" as const, content: "past" },
            { role: "assistant" as const, content: "answered" },
            ...Array.from({ length: n }, (_, i) => ({ role: "user" as const, content: `recent${i}` })),
            { role: "user" as const, content: `[B]: new\n\n(current message) ${part}` },
          ],
          thisTurn: "# Now\n\n## Memory",
          thisTurnFound: "## Memory",
        };
        const text = computerPrompt(turn, "Start here");
        expect(text).toStartWith("# Now\n\nStart here\n\n## Memory");
        expect(text).toEndWith(part);
        expect(text.split("question")).toHaveLength(2);
        expect(text.includes("past")).toBe(!resume && !handoff);
        expect(text.includes("Brief")).toBe(!resume && !!handoff);
        expect(text.includes("[B]: new")).toBe(resume || !handoff);
        expect(text.includes("recent")).toBe(n > 0 && (resume || !handoff));
      }
});

test("2a11200a8d ec07b833b0 7ebfa70cdf own attachments are news and only the latest missed mention remains", () => {
  const names = new Map([["person", "Ana"]]);
  for (const n of [1, 2, 5])
    for (const mediaKind of [undefined, "gif", "sticker", "voice"]) {
      const person = (id: string, meta = {}) =>
        ({ id, authorType: "person", authorUserId: "person", authorAgentId: null, body: id, meta }) as Message;
      const history = [
        person("first"),
        ...Array.from({ length: n }, (_, i) => ({
          ...person(`m${i}`),
          authorType: "agent" as const,
          authorAgentId: "me",
          authorUserId: null,
          body: `answer${i}`,
          meta: { artifacts: [{ id: `file${i}`, title: `name${i}` }], unreachedAgents: [`absent${i}`] },
        })),
        person("last", { replyTo: { authorName: "Bob", mediaKind } }),
      ];
      const turns = toTurns(history, "me", names, "last");
      expect(turns.length).toBe(2 * n + 1);
      const text = turns.map((m) => m.content).join("\n");
      expect(text).toContain("(replying to Bob");
      for (let i = 0; i < n; i++) {
        expect(turns[2 * i + 1]).toEqual({ role: "assistant", content: `answer${i}` });
        expect(turns[2 * i + 2]?.content).toContain(`artifact file${i}`);
        expect(text.includes(`absent${i}`)).toBe(i === n - 1);
      }
    }
});

test("c87f1ba055 a named checkout wins before older messages are rendered, with exact author and name boundaries", () => {
  const repos = ["team/web", "org/app.v2", "org/a", "team/app.v2"];
  const present = repos.map((repo) => ({ repo, dir: `repos/${repo}` }));
  for (const [text, expected] of [
    ["TEAM/WEB", "team/web"],
    ["https://github.com/org/a.git", "org/a"],
    ["app.v2", "org/app.v2"],
    ["webhooks other/web app-v2", null],
    ["web/file a", null],
    ["team/app.v2", "team/app.v2"],
  ] as const)
    expect(namedRepo(repos, [text])).toBe(expected);
  for (const n of [1, 8, 9, 1000]) {
    let reads = 0;
    const messages = Array.from({ length: n }, (_, i) => ({
      get content() {
        reads++;
        return i === 0 ? "org/a" : "none";
      },
    }));
    for (const trigger of ["team/web", "none"]) {
      reads = 0;
      const chosen = codeStart({ present, primary: "org/app.v2", credit: "credit" }, { trigger, messages });
      const want = trigger === "team/web" ? "team/web" : n > 8 ? "org/app.v2" : "org/a";
      expect(chosen.cwd).toBe(`repos/${want}`);
      expect(chosen.start).toEndWith("\ncredit");
      expect(reads).toBe(trigger === "none" ? Math.min(n, 8) : 0);
    }
  }
});

test("checkout selection reads only visible text, in descending order of recency", () => {
  const present = ["team/main", "team/app", "team/web"].map((repo) => ({ repo, dir: repo }));
  const hidden: ContentBlock = { type: "opaque", provider: "test", data: { repo: "team/web" } };
  const mentions: ContentBlock[] = [
    { type: "text", text: "team/app" },
    { type: "tool_use", id: "1", name: "read", input: { repo: "team/app" } },
    { type: "tool_result", toolUseId: "1", content: "team/app" },
  ];
  for (const mention of mentions) {
    const messages = [{ content: "team/web" }, { content: [hidden, mention] }, { content: [hidden] }];
    for (const trigger of ["", "team/main"]) {
      expect(codeStart({ present, primary: "TEAM/WEB" }, { trigger, messages }).cwd).toBe(trigger || "team/app");
    }
  }
  for (const size of [0, 1]) {
    const turn = {
      trigger: "",
      get messages(): never {
        throw Error("unnecessary history");
      },
    };
    expect(codeStart({ present: present.slice(0, size) }, turn).cwd).toBe(size ? "team/main" : "");
  }
  for (const primary of [undefined, "missing", "TEAM/WEB"]) {
    expect(codeStart({ present, primary }, { trigger: "", messages: [] }).cwd).toBe(
      primary === "TEAM/WEB" ? "team/web" : "team/main",
    );
  }
});

test("b22fa57759 a short prefix repeats the request only above 4000 characters", () => {
  const blocks = [{ turn: true, text: "# Here" }];
  const base = turnNotes(blocks, 0, [{ role: "user", content: "" }]).notes?.text ?? "";
  const fixed = base.split("\n\n").reduce((n, section) => n + section.length, 0);
  for (const prior of [1, 2, 3]) {
    for (const total of [3999, 4000, 4001]) {
      const messages: ModelMessage[] = Array.from({ length: prior }, () => ({ role: "assistant", content: "" }));
      messages[0] = { role: "assistant", content: [{ type: "text", text: "x".repeat(total - fixed - 1) }] };
      messages.push({ role: "user", content: "?" });
      expect(turnNotes(blocks, prior, messages).notes?.text.includes("## Current request, again")).toBe(
        prior === 3 || total > 4000,
      );
    }
  }
});

test("runs of authors alternate from user to user, preserving every intervening part in order", () => {
  for (let mask = 0; mask < 256; mask++) {
    const history = Array.from({ length: 8 }, (_, i) => {
      const own = Boolean(mask & (1 << i));
      return {
        id: String(i),
        authorType: own ? "agent" : "person",
        authorUserId: own ? null : "person",
        authorAgentId: own ? "me" : null,
        body: `part-${i}`,
        meta: {},
      } as Message;
    });
    const first = history.findIndex((m) => m.authorType === "person");
    const last = history.map((m) => m.authorType).lastIndexOf("person");
    const turns = toTurns(history, "me", new Map());
    expect(turns.length % 2).toBe(first === -1 ? 0 : 1);
    expect(turns.map((t) => t.role)).toEqual(turns.map((_, i) => (i % 2 ? "assistant" : "user")));
    const kept: string[] =
      turns
        .map((t) => t.content)
        .join("\n")
        .match(/part-\d/g) ?? [];
    expect(kept).toEqual(first === -1 ? [] : history.slice(first, last + 1).map((m) => m.body));
  }
});
