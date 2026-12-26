import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { captureLesson } from "@/components/teach/capture";
import { createFakeApi, ORG_ID } from "./fake-api";
import { renderApp, screen, settle } from "./render";

const restore: (() => void)[] = [];
function stub(on: object, key: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(on, key);
  restore.push(() => {
    if (descriptor) Object.defineProperty(on, key, descriptor);
    else Reflect.deleteProperty(on, key);
  });
  Object.defineProperty(on, key, { configurable: true, writable: true, value });
}
afterEach(() => {
  cleanup();
  for (const reset of restore.splice(0).reverse()) reset();
});

const click = (el: Element) => act(async () => fireEvent.click(el));
const dialog = () => within(screen().getByRole("dialog", { name: "Ensinar ao Doug" }));
const button = (name: string | RegExp) => dialog().getByRole("button", { name }) as HTMLButtonElement;
const check = (name: RegExp) => dialog().getByRole("checkbox", { name });
const teach = async () => {
  await click(screen().getByRole("button", { name: "Ensinar ao Doug" }));
  await settle();
};
const prototype = (tag: string) => Object.getPrototypeOf(document.createElement(tag));
function canvas() {
  let n = 0;
  stub(prototype("canvas"), "getContext", () => ({ drawImage() {} }));
  stub(prototype("canvas"), "toDataURL", () => `data:image/jpeg;base64,image${++n}`);
}
function screenTrack() {
  let stopped = false;
  const track = {
    stop: () => {
      stopped = true;
    },
    readyState: "live",
    addEventListener() {},
  };
  return { stream: { getTracks: () => [track], getVideoTracks: () => [track] }, stopped: () => stopped };
}

test("a shared screen stays local until a frame is selected. Edits and enabling Doug require fresh validation", async () => {
  const api = createFakeApi();
  let requests = 0;
  const { stream, stopped } = screenTrack();
  stub(navigator, "mediaDevices", {
    getDisplayMedia: async (options: DisplayMediaStreamOptions) => {
      expect(options.audio).toBe(false);
      requests++;
      return stream;
    },
  });
  await renderApp(`/org/${ORG_ID}/settings/skills`, { api });
  await settle(8);
  await teach();
  expect(button("Mostrar a tela").disabled).toBe(true);
  expect(button("Escolher capturas").disabled).toBe(true);
  expect(requests).toBe(0);
  await click(check(/Autorizo/));
  canvas();
  const video = prototype("video");
  for (const [key, value] of Object.entries({
    srcObject: null,
    videoWidth: 1920,
    videoHeight: 1080,
    readyState: 4,
    play: async () => {},
  }))
    stub(video, key, value);
  const drafts: unknown[] = [];
  const saves: unknown[] = [];
  api.skills.draftTaught = async (_, input) => {
    drafts.push(input);
    return { name: "gerar-relatorio", description: "Quando solicitado", body: "Abra o menu", canEnable: true };
  };
  api.skills.saveTaught = async (orgId, input) => {
    saves.push(input);
    return api.skills.create(orgId, { ...input, personal: true });
  };
  await click(button("Mostrar a tela"));
  expect(requests).toBe(1);
  expect(stopped()).toBe(false);
  await click(button("Parar e revisar"));
  expect(stopped()).toBe(true);
  expect(button("Enviar à IA (0)").disabled).toBe(true);
  await click(check(/Captura 2/));
  expect(drafts).toEqual([]);
  await click(button("Enviar à IA (1)"));
  expect(drafts).toEqual([{ consent: true, language: "pt-BR", frames: ["image2"] }]);
  expect(saves).toEqual([]);
  expect(button("Salvar habilidade").disabled).toBe(true);
  await click(check(/Revisei/));
  expect(button("Salvar habilidade").disabled).toBe(false);
  await act(async () =>
    fireEvent.change(dialog().getByRole("textbox", { name: /Instruções/ }), { target: { value: "Escolha [mês]." } }),
  );
  expect(button("Salvar habilidade").disabled).toBe(true);
  await click(check(/Revisei/));
  await click(check(/Disponibilizar/));
  expect(button("Salvar habilidade").disabled).toBe(true);
  await click(check(/Revisei/));
  await click(button("Salvar habilidade"));
  expect(saves).toEqual([
    { name: "gerar-relatorio", description: "Quando solicitado", body: "Escolha [mês].", reviewed: true, enable: true },
  ]);
  expect(screen().queryByRole("dialog", { name: "Ensinar ao Doug" })).toBeNull();
});

test("a phone can mask local screenshots, approve only the edited copy and discard during analysis", async () => {
  const api = createFakeApi();
  stub(navigator, "mediaDevices", undefined);
  await renderApp(`/org/${ORG_ID}/settings/skills`, { api });
  await settle(8);
  await teach();
  expect(dialog().queryByRole("button", { name: "Mostrar a tela" })).toBeNull();
  await click(check(/Autorizo/));
  canvas();
  stub(globalThis, "createImageBitmap", async () => ({ width: 117, height: 253, close() {} }));
  stub(URL, "createObjectURL", () => "blob:local");
  stub(URL, "revokeObjectURL", () => {});
  stub(prototype("canvas"), "getContext", function (this: HTMLCanvasElement) {
    return {
      canvas: this,
      drawImage() {},
      fillRect() {},
      putImageData() {},
      getImageData: () => ({ data: new Uint8ClampedArray(128) }),
    };
  });
  stub(prototype("canvas"), "toBlob", (done: (blob: Blob) => void) =>
    done(new Blob(["masked"], { type: "image/png" })),
  );
  let aborted = false;
  let sent = false;
  api.skills.draftTaught = async (_, input, signal) => {
    sent = true;
    expect(input.frames).toEqual(["image2"]);
    return new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("discarded"));
      }),
    );
  };
  const chooser = screen()
    .getByRole("dialog", { name: "Ensinar ao Doug" })
    .querySelector('input[type="file"]') as HTMLInputElement;
  await act(async () =>
    fireEvent.change(chooser, { target: { files: [new File(["private"], "sensitive.png", { type: "image/png" })] } }),
  );
  expect(sent).toBe(false);
  await click(check(/Captura 1/));
  await click(button("Revisar imagem"));
  await settle(5);
  const review = within(screen().getByRole("dialog", { name: "Revisar imagem" }));
  await click(review.getByRole("button", { name: "Área marcada" }));
  await settle(5);
  await click(review.getByRole("button", { name: "Usar cópia desfocada" }));
  expect(button("Enviar à IA (0)").disabled).toBe(true);
  await click(check(/Captura 1/));
  await click(button("Enviar à IA (1)"));
  expect(sent).toBe(true);
  await click(button("Descartar"));
  expect(aborted).toBe(true);
  await teach();
  expect(button("Escolher capturas").disabled).toBe(true);
});

test("discard before the picker resolves stops a late stream and draws no frame", async () => {
  const { stream, stopped } = screenTrack();
  stub(navigator, "mediaDevices", { getDisplayMedia: async () => stream });
  const controller = new AbortController();
  const unexpected = () => {
    throw new Error("Discarded demonstration");
  };
  captureLesson(controller.signal, { onFrame: unexpected, onStop: unexpected, onError: unexpected });
  controller.abort();
  await Promise.resolve();
  expect(stopped()).toBe(true);
});
