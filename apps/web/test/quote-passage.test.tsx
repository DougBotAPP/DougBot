import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { MessageBody } from "@/chat/MessageBody";
import { selectedPassages } from "@/chat/passages";
import { placeQuote } from "@/chat/QuoteSelection";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
});

/** Where `words` start (or end) under `root`. */
function spot(root: Element, words: string, end = false): [Text, number] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const at = n.data.indexOf(words);
    if (at >= 0) return [n, end ? at + words.length : at];
  }
  throw new Error(`no "${words}"`);
}
function select(from: [Text, number], to: [Text, number]) {
  const selection = document.getSelection() as Selection;
  selection.removeAllRanges();
  const range = document.createRange();
  range.setStart(...from);
  range.setEnd(...to);
  selection.addRange(range);
  return selection;
}

describe("what a selection quotes", () => {
  /** The messages in a conversation, and the passages from `from` (its start) to `to` (its end). */
  const passages = (bodies: string[], from: string, to: string) => {
    const { container } = render(
      <div className="shell__main--chat">
        {bodies.map((body) => (
          <article key={body}>
            <button type="button">Autor</button>
            <MessageBody body={body} resolveMention={() => "Ana"} />
          </article>
        ))}
      </div>,
    );
    const view = container.querySelector(".shell__main--chat") as Element;
    return selectedPassages(view, select(spot(view, from), spot(view, to, true)));
  };

  test("only the selected words, never the whole message", () => {
    expect(passages(["um dois **três quatro** cinco"], "dois", "três")).toEqual(["dois três"]);
    expect(passages(["linha um\nlinha dois\n\noutro parágrafo"], "um", "outro")).toEqual(["um\nlinha dois\n\noutro"]);
  });

  test("a list keeps its marks, but not on an item cut in its middle nor on one alone", () => {
    const list = "- abrir o painel\n- rodar os testes\n- publicar";
    expect(passages([list], "abrir", "testes")).toEqual(["- abrir o painel\n- rodar os testes"]);
    cleanup();
    expect(passages([list], "painel", "testes")).toEqual(["painel\n- rodar os testes"]);
    cleanup();
    expect(passages([list], "rodar", "testes")).toEqual(["rodar os testes"]);
    cleanup();
    expect(passages(["Depois:\n4. quatro\n5. cinco"], "quatro", "cinco")).toEqual(["4. quatro\n5. cinco"]);
  });

  test("code keeps its indent and leaves the card's own bar out", () => {
    const code = "antes\n\n```ts\nif (a) {\n  b();\n}\n```\n\ndepois";
    expect(passages([code], "antes", "depois")).toEqual(["antes\n\n`if (a) {`\n`  b();`\n`}`\n\ndepois"]);
  });

  test("a table's cells stay apart", () => {
    const table = "| Plano | Preço |\n| --- | --- |\n| Base | 10 |\n| Pro | 20 |";
    expect(passages([table], "Plano", "20")).toEqual(["Plano · Preço\nBase · 10\nPro · 20"]);
  });

  test("over two messages, one passage each, with nothing of what stands between them", () => {
    expect(passages(["primeira mensagem", "segunda mensagem"], "mensagem", "segunda")).toEqual(["mensagem", "segunda"]);
  });

  test("nothing selected, or a selection begun elsewhere, quotes nothing", () => {
    const view = render(
      <div className="shell__main--chat">
        <MessageBody body="aqui" />
      </div>,
    ).container.querySelector(".shell__main--chat") as Element;
    expect(selectedPassages(view, null)).toEqual([]);
    const other = render(
      <div className="shell__main--chat">
        <MessageBody body="ali" />
      </div>,
    ).container;
    expect(selectedPassages(view, select(spot(other, "ali"), spot(other, "ali", true)))).toEqual([]);
  });
});

describe("where the button stands", () => {
  const list = { left: 100, top: 50, right: 700, bottom: 650 };
  const size = { width: 80, height: 40 };
  const at = (top: number, bottom: number, touch = false) =>
    placeQuote({ left: 300, right: 400, top, bottom }, size, list, touch);
  test("over the words, under them with no room or on touch, in reach over a long selection, away once scrolled out", () => {
    expect(at(300, 320)).toEqual({ left: 310, top: 254 });
    expect(at(60, 80)).toEqual({ left: 310, top: 86 });
    expect(at(300, 320, true)).toEqual({ left: 310, top: 348 });
    expect(at(0, 900)).toEqual({ left: 310, top: 598 });
    expect(at(-40, 20)).toBeNull();
  });
});

describe("Citar in the conversation", () => {
  const box = () => document.getElementById(`composer-${ENG_ID}`) as HTMLTextAreaElement;
  const messageWith = (text: string) => {
    const el = screen()
      .getAllByRole("article")
      .findLast((a) => a.textContent?.includes(text));
    if (!el) throw new Error(`no message with ${text}`);
    return el;
  };
  const pick = async (message: Element, from: string, to = from) => {
    await act(async () => {
      select(spot(message, from), spot(message, to, true));
      document.dispatchEvent(new Event("selectionchange"));
    });
    await settle(3);
  };
  const button = () => screen().queryByRole("button", { name: "Citar" });
  const type = (value: string, caret = value.length) =>
    act(async () => {
      const el = box();
      el.focus();
      fireEvent.change(el, { target: { value } });
      el.setSelectionRange(caret, caret);
    });

  test("two quotes and two comments, one taken out, sent as one message", async () => {
    const api = createFakeApi(seedState());
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);
    const message = messageWith("o login está devolvendo 401");
    expect(button()).toBeNull();

    // In the middle of a draft: what was before stays above, what was after below, the caret between them.
    await type("antes depois", 5);
    await pick(message, "o login");
    await act(async () => fireEvent.click(button() as HTMLElement));
    expect(box().value).toBe("antes\n\n> o login\n\n\n\ndepois");
    expect(document.activeElement).toBe(box());
    expect(box().selectionStart).toBe("antes\n\n> o login\n\n".length);
    expect(button()).toBeNull();

    await type("> o login\n\ncomentário um");
    await pick(message, "401");
    await act(async () => fireEvent.keyDown(window, { key: "(", code: "Digit9", ctrlKey: true, shiftKey: true }));
    await type(`${box().value}comentário dois`);
    const body = "> o login\n\ncomentário um\n\n> 401\n\ncomentário dois";
    expect(box().value).toBe(body);

    // One × each; it takes the quote alone.
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Remover citação: o login" })));
    expect(box().value).toBe("comentário um\n\n> 401\n\ncomentário dois");
    await type(body);
    await act(async () => fireEvent.keyDown(box(), { key: "Enter" }));
    await settle(4);
    expect(box().value).toBe("");
    const sent = messageWith("comentário dois");
    expect(Array.from(sent.querySelectorAll("blockquote"), (q) => q.textContent)).toEqual(["o login", "401"]);
    expect(within(sent).getByText("comentário um").closest("blockquote")).toBeNull();
  });

  test("a selection that takes the caret away while the box keeps the focus doesn't lose its place", async () => {
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(seedState()) });
    await settle(8);
    await type("comentário");
    await act(async () => document.dispatchEvent(new Event("selectionchange")));
    // What Chrome answers for a focused box once the selection is in a message.
    Object.defineProperty(box(), "selectionEnd", { configurable: true, get: () => 0 });
    await pick(messageWith("o login está devolvendo 401"), "401");
    await act(async () => fireEvent.click(button() as HTMLElement));
    expect(box().value).toBe("comentário\n\n> 401\n\n");
  });

  test("a thread's passage goes to the thread's composer, the channel's to the channel's", async () => {
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}?thread=m-1`, { api: createFakeApi(seedState()) });
    await settle(10);
    const threadBox = document.getElementById("composer-m-1") as HTMLTextAreaElement;
    const panel = threadBox.closest(".thread-panel__chat") as HTMLElement;
    const inThread = panel.querySelector("article .md--message") as HTMLElement;
    const inChannel = Array.from(document.querySelectorAll("article .md--message")).find(
      (el) => !panel.contains(el) && el.textContent?.includes("devolvendo 401"),
    ) as HTMLElement;

    await pick(inThread, "devolvendo");
    await act(async () => fireEvent.click(button() as HTMLElement));
    expect([threadBox.value, box().value]).toEqual(["> devolvendo\n\n", ""]);

    await pick(inChannel, "401");
    await act(async () => fireEvent.click(button() as HTMLElement));
    expect([threadBox.value, box().value]).toEqual(["> devolvendo\n\n", "> 401\n\n"]);
  });

  test("in the right click over the selection", async () => {
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(seedState()) });
    await settle(8);
    const message = messageWith("o login está devolvendo 401");
    await pick(message, "devolvendo");
    const [node] = spot(message, "devolvendo");
    // The test DOM's `containsNode` ignores partly selected nodes; a browser's counts them, as asked.
    const selection = document.getSelection() as Selection;
    selection.containsNode = (n) => selection.getRangeAt(0).intersectsNode(n);
    await act(async () => fireEvent.contextMenu(node.parentElement as Element, { clientX: 40, clientY: 60 }));
    await settle(2);
    const menu = screen().getByRole("menu", { name: "Ações" });
    await act(async () => fireEvent.click(within(menu).getByRole("menuitem", { name: "Citar" })));
    await settle(2);
    expect(box().value).toBe("> devolvendo\n\n");
  });
});
