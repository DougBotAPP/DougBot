import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { Composer, type ComposerProps } from "../src";
import { fakeMicrophone, composerVoiceLabels as labels } from "../testing/microphone";

afterEach(cleanup);

const delivery = {
  mode: "queue",
  label: "Enviar depois",
  caption: "O agente lê quando terminar o trabalho atual.",
  options: "Opções de envio",
  steer: "Adicionar agora",
  steerHint: "Sem interromper",
  queue: "Enviar depois",
  queueHint: "Na fila",
  now: "Parar e enviar",
};
const body = () => within(document.body);
const button = (name: string) => body().getByRole("button", { name });
const open = () => act(async () => fireEvent.keyDown(button(delivery.options), { key: "ArrowDown" }));
const pick = (name: string) =>
  act(async () => fireEvent.click(body().getByRole("menuitem", { name: new RegExp(name) })));

function setup(overrides: Partial<ComposerProps> = {}) {
  const calls: Parameters<ComposerProps["onSend"]>[] = [];
  render(
    <Composer
      value="  use a foto da varanda  "
      onChange={() => {}}
      label="Mensagem"
      sendLabel="Enviar"
      onSend={(...args) => calls.push(args)}
      delivery={delivery}
      {...overrides}
    />,
  );
  return calls;
}

test("the button names and describes the default, Enter uses it, Ctrl/⌘ Enter interrupts and Shift Enter stays a newline", () => {
  const sent = setup();
  const field = body().getByRole("textbox");
  const primary = button(delivery.queue);
  expect(document.getElementById(primary.getAttribute("aria-describedby") ?? "")?.textContent).toBe(delivery.caption);
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  fireEvent.click(primary);
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(field, { key: "Enter", metaKey: true });
  expect(sent.map(([, opts]) => opts)).toEqual([
    { interrupt: false },
    { interrupt: false },
    { interrupt: true },
    { interrupt: true },
  ]);
});

test("the unlayered theme only gives icon tools a fixed width, leaving room for the delivery label", () => {
  setup();
  const submit = button(delivery.queue);
  const card = submit.closest(".ac-composer");
  if (!card) throw new Error("Missing composer");
  card.setAttribute("data-theme", "dark");
  for (const sheet of ["doug", "vidro"]) {
    const css = readFileSync(new URL(`../src/styles/${sheet}.css`, import.meta.url), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!selector?.includes(".ac-composer__tools") || !/(^|[;\s])width:\s*\d+px/.test(body ?? "")) continue;
      expect(submit.matches(selector.trim())).toBe(false);
    }
  }
});

for (const [label, expected] of [
  [delivery.steer, { delivery: "steer" }],
  [delivery.queue, { delivery: "queue" }],
  [delivery.now, { interrupt: true }],
] as const) {
  test(`one press on ${label} sends the draft once`, async () => {
    const sent = setup();
    await open();
    await pick(label);
    expect(sent).toEqual([["use a foto da varanda", expected]]);
  });
}

test("no stop permission hides the interrupt and keeps the shortcut from interrupting", async () => {
  const sent = setup({ delivery: { ...delivery, now: null } });
  fireEvent.keyDown(body().getByRole("textbox"), { key: "Enter", ctrlKey: true });
  expect(sent).toEqual([["use a foto da varanda", { interrupt: false }]]);
  await open();
  expect(body().getAllByRole("menuitem")).toHaveLength(2);
  expect(body().queryByText(delivery.now)).toBeNull();
});

test("an attachment alone can go in the queue, while a blocked send never opens the menu", async () => {
  const sent = setup({ value: "", canSendEmpty: true });
  await open();
  await pick(delivery.queue);
  expect(sent).toEqual([["", { delivery: "queue" }]]);
  cleanup();
  const blocked = setup({ sendBlocked: true });
  expect(button(delivery.options).hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(body().getByRole("textbox"), { key: "Enter", ctrlKey: true });
  expect(blocked).toEqual([]);
});

test("the empty field keeps the original stop action", () => {
  let stopped = 0;
  setup({ value: "", working: { stopLabel: "Parar", onStop: () => stopped++ } });
  expect(body().queryByRole("button", { name: delivery.options })).toBeNull();
  fireEvent.click(button("Parar"));
  expect(stopped).toBe(1);
});

test("a voice take with a file keeps its own send and never interrupts or submits the text separately", async () => {
  const restore = fakeMicrophone();
  try {
    let takes = 0;
    const sent = setup({
      value: "",
      canSendEmpty: true,
      attachments: <span>foto.png</span>,
      voice: { labels, scope: "c", onTake: () => takes++, onNotice: () => {} },
    });
    expect(button(delivery.options)).toBeTruthy();
    await act(async () => {
      fireEvent.pointerDown(button(labels.record), { button: 0 });
      fireEvent.pointerUp(window);
    });
    await act(() => Bun.sleep(800));
    await act(async () => fireEvent.click(button(labels.finish)));
    expect(body().getByText("foto.png")).toBeTruthy();
    expect(body().queryByRole("button", { name: delivery.options })).toBeNull();
    await act(async () => fireEvent.click(button(labels.send)));
    expect(takes).toBe(1);
    expect(sent).toEqual([]);
  } finally {
    restore();
  }
});
