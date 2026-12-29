import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setupDom } from "../../../packages/ui/testing/dom";
import { agentReply, chatView, createDraftCoalescer, createDraftRenderer, outgoing, setReply } from "../src/panel-chat";
import { attachmentTray, fileCards } from "../src/panel-files";

setupDom();

const globals = globalThis as { chrome?: unknown; XMLHttpRequest?: unknown };
const originalChrome = globals.chrome;
const agent = { id: "doug", handle: "doug", name: "Doug", role: "Gerente da operação" };
const avatar = () => document.createElement("span");
const base = "https://test.invalid/api/app/organizations/workspace/artifacts";

beforeEach(() => {
  globals.chrome = { i18n: { getMessage: (key: string) => key } };
  document.documentElement.lang = "pt-BR";
});

afterEach(() => {
  if (originalChrome === undefined) delete globals.chrome;
  else globals.chrome = originalChrome;
});

describe("panel conversation", () => {
  it("groups only consecutive replies from the same agent, even across a work trail", () => {
    const list = document.createElement("div");
    const first = agentReply(agent, avatar, null, "2026-12-11T23:54:00Z");
    expect(first.node.querySelector("time")?.dateTime).toBe("2026-12-11T23:54:00.000Z");
    expect(first.node.textContent).not.toContain(agent.role);
    const trail = document.createElement("div");
    trail.className = "trail";
    list.append(first.node, trail);
    const next = agentReply(agent, avatar, trail);
    expect(next.node.querySelector(".msg__head")).toBeNull();
    expect(next.node.ariaLabel).toBe("Doug");
    const other = agentReply({ ...agent, id: "leo", name: "Leo" }, avatar, next.node, "invalid");
    expect(other.node.querySelector(".msg__name")?.textContent).toBe("Leo");
    expect(other.node.querySelector("time")).toBeNull();
    expect(agentReply(agent, avatar, outgoing("ok")).node.querySelector(".msg__head")).not.toBeNull();
  });

  it("replaces streamed Markdown, skips empty directives and keeps file-only replies", () => {
    const { body } = agentReply(agent, avatar, null);
    expect(setReply(body, "**Parcial**")).toBe(true);
    expect(body.querySelector("strong")?.textContent).toBe("Parcial");
    expect(setReply(body, "::card[hidden]\n::images[hidden]")).toBe(false);
    const files = fileCards({ artifacts: [{ id: "report", version: 1, title: "Resumo.pdf" }] }, base);
    expect(setReply(body, "", files)).toBe(true);
    expect(body.textContent).toBe("Resumo.pdf");
    expect(outgoing("<img>").querySelector("img")).toBeNull();
  });

  it("keeps the reading position until the person jumps back to the latest message", () => {
    const chat = chatView();
    Object.defineProperty(chat.list, "scrollHeight", { value: 800 });
    chat.list.scrollTop = 90;
    chat.list.dispatchEvent(new Event("scroll"));
    chat.scrollDown();
    expect(chat.list.scrollTop).toBe(90);
    const latest = chat.view.querySelector("button");
    expect(latest?.hidden).toBe(false);
    latest?.click();
    expect(chat.list.scrollTop).toBe(800);
    expect(latest?.hidden).toBe(true);
    chat.disconnect();
  });

  it("puts horizontally scrollable code and tables in reach of keyboard users", () => {
    const { body } = agentReply(agent, avatar, null);
    const long = "data".repeat(150);
    setReply(body, `\`\`\`\n${long}\n\`\`\`\n\n| Result |\n| -- |\n| ${long} |`);
    expect(body.querySelector("pre")?.tabIndex).toBe(0);
    expect(body.querySelector<HTMLElement>(".md-table")?.tabIndex).toBe(0);
  });

  it("streams Markdown incrementally with exact DOM parity across paragraphs, fences, tables, and non-prefix resets", () => {
    const streamed = agentReply(agent, avatar, null).body;
    const reference = agentReply(agent, avatar, null).body;
    const draft = createDraftRenderer(streamed);

    const chunks = [
      "First **paragraph**",
      "First **paragraph** with `code`.\n\nSecond",
      "First **paragraph** with `code`.\n\nSecond *para*.\n\n```ts\nconst a = 1;\n\nconst b = 2;",
      "First **paragraph** with `code`.\n\nSecond *para*.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n~~~txt\ninside tilde\n\nstill tilde",
      "First **paragraph** with `code`.\n\nSecond *para*.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n~~~txt\ninside tilde\n\nstill tilde\n~~~\n\n| Col |\n| --- |\n| Val |\n\nFinal tail",
    ];

    let committedFirstP: Element | null = null;
    let committedPre: HTMLPreElement | null = null;

    for (const chunk of chunks) {
      const hasStreamed = draft.update(chunk);
      const hasRef = setReply(reference, chunk);
      expect(hasStreamed).toBe(hasRef);
      expect(streamed.innerHTML).toBe(reference.innerHTML);

      // Once paragraph 1 is committed at `\n\n`, its DOM node is never torn down or replaced.
      if (chunk.includes("\n\nSecond")) {
        const firstP = streamed.firstElementChild;
        if (!committedFirstP) committedFirstP = firstP;
        else expect(firstP).toBe(committedFirstP);
      }
      // Once the ``` fenced block closes and gets followed by `\n\n`, its <pre> node stays stable too.
      if (chunk.includes("```\n\n")) {
        const pre = streamed.querySelector("pre");
        if (!committedPre) committedPre = pre;
        else expect(pre).toBe(committedPre);
      }
    }

    // CRLF line endings produce exact parity as well.
    draft.reset();
    const crlf = "Line one\r\n\r\n```\r\na\r\n\r\nb\r\n```\r\n\r\nLine two";
    expect(draft.update(crlf)).toBe(setReply(reference, crlf));
    expect(streamed.innerHTML).toBe(reference.innerHTML);

    // Non-prefix edit (shrinking or editing an earlier committed paragraph) falls back cleanly to full re-render.
    const rewritten = "Rewritten opening\n\nDifferent ending";
    expect(draft.update(rewritten)).toBe(setReply(reference, rewritten));
    expect(streamed.innerHTML).toBe(reference.innerHTML);

    // Hidden directives only return false until visible text arrives.
    expect(draft.update("::card[hidden]\n\n::images[hidden]")).toBe(false);
    expect(streamed.hasChildNodes()).toBe(false);
  });

  it("coalesces bursty draft frames to rAF when visible, 50ms timer when hidden, and cancels on final message", async () => {
    const painted: string[] = [];
    const queuedRafs = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    let hidden = false;

    const coalescer = createDraftCoalescer<string>((text) => painted.push(text), {
      hiddenDelayMs: 25,
      isHidden: () => hidden,
      raf: (cb) => {
        const id = nextRafId++;
        queuedRafs.set(id, cb);
        return id;
      },
      cancelRaf: (id) => {
        queuedRafs.delete(id);
      },
    });

    // Visible: multiple rapid drafts schedule only one rAF and deliver only the latest text.
    coalescer.schedule("a");
    coalescer.schedule("ab");
    coalescer.schedule("abc");
    expect(queuedRafs.size).toBe(1);
    expect(painted).toEqual([]);
    const [rafCb] = queuedRafs.values();
    queuedRafs.clear();
    rafCb?.(16);
    expect(painted).toEqual(["abc"]);

    // Cancel before rAF fires (e.g. authoritative message.created arrived first): never paints stale draft.
    coalescer.schedule("stale");
    expect(queuedRafs.size).toBe(1);
    coalescer.cancel();
    expect(queuedRafs.size).toBe(0);
    expect(painted).toEqual(["abc"]);

    // Hidden tab: coalesces via timer instead of rAF.
    hidden = true;
    coalescer.schedule("h1");
    coalescer.schedule("h2");
    expect(queuedRafs.size).toBe(0);
    await new Promise((r) => setTimeout(r, 45));
    expect(painted).toEqual(["abc", "h2"]);

    // Flush paints synchronously and cancels timer.
    coalescer.schedule("sync");
    coalescer.flush();
    expect(painted).toEqual(["abc", "h2", "sync"]);
  });
});

describe("panel attachments", () => {
  it("links the newest visible version and falls back to a file icon if the thumbnail fails", () => {
    const artifacts = [
      { id: "a/b", version: 1, title: "old.png" },
      { id: "a/b", version: 2, title: "new.png" },
      { id: "removed", deleted: true },
      { id: "vector", version: 1, title: "vector.svg" },
    ];
    const files = fileCards({ artifacts }, base);
    expect(files?.querySelectorAll("a").length).toBe(2);
    expect(files?.querySelector("a")?.href).toBe(`${base}/a%2Fb/file?version=2`);
    expect(files?.querySelectorAll("img").length).toBe(1);
    const preview = files?.querySelector("img");
    expect(preview?.src).toBe(`${base}/a%2Fb/picture?size=tile&version=2`);
    preview?.dispatchEvent(new Event("error"));
    expect(files?.querySelectorAll(".icon--file").length).toBe(2);
    expect(fileCards({ artifacts: [{ id: "gone", deleted: true }] }, base)).toBeNull();
  });

  it("keeps the current selection on an oversized batch and lets the user remove a file", () => {
    const files = attachmentTray(document.createElement("textarea"), () => {});
    const file = new File(["data"], "report.csv");
    files.add([file]);
    files.add(Array(10).fill(file));
    expect(files.count).toBe(1);
    expect(files.tray.querySelector(".picked-note")?.textContent).toBe("filesLimit");
    files.tray.querySelector("button")?.click();
    expect(files.count).toBe(0);
    expect(files.tray.textContent).toBe("");
  });

  it("retries only the failed upload and cancels in-flight files when leaving the chat", async () => {
    const original = globals.XMLHttpRequest;
    const sent: FormData[] = [];
    globals.XMLHttpRequest = class {
      upload = {};
      status = 0;
      response = {};
      onloadend = () => {};
      open() {}
      send(form: FormData) {
        sent.push(form);
        if (sent.length === 4) return;
        this.status = sent.length === 2 ? 503 : 201;
        this.response = { id: `id${sent.length}` };
        this.onloadend();
      }
      abort() {
        this.onloadend();
      }
    };
    try {
      const input = document.createElement("textarea");
      const files = attachmentTray(input, () => {});
      files.add([new File(["1"], "one.csv"), new File(["2"], "two.csv")]);
      expect(await files.upload(base, "channel", "thread")).toBeNull();
      expect(files.count).toBe(2);
      expect(input.readOnly).toBe(false);
      const result = await files.upload(base, "channel", "thread");
      expect(result?.map((file) => file.id)).toEqual(["id1", "id3"]);
      expect(sent.map((form) => (form.get("file") as File).name)).toEqual(["one.csv", "two.csv", "two.csv"]);
      expect(sent[0]?.get("threadId")).toBe("thread");
      files.clear();
      files.add([new File(["3"], "three.csv")]);
      const pending = files.upload(base, "other", null);
      expect(files.busy).toBe(true);
      expect(sent[3]?.has("threadId")).toBe(false);
      files.clear();
      expect(await pending).toBeNull();
      expect(files.busy).toBe(false);
      expect(files.tray.textContent).toBe("");
    } finally {
      globals.XMLHttpRequest = original;
    }
  });
});
