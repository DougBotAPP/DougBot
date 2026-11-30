import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { ClientPortalPage } from "@/pages/ClientPortalPage";
import { settle } from "./render";

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("ClientPortalPage media attachment modal", () => {
  test("clicking a media attachment opens the shared modal viewer and arrows move between video and image", async () => {
    const payload = {
      client: { client: "acme", name: "Acme Studio", logo: null },
      waiting: [
        {
          id: "post-1",
          title: "Campanha de Verão",
          type: "reel",
          status: "sent",
          caption: "Legenda do post",
          version: 1,
          video: true,
          media: [
            { id: "m-video", kind: "video", name: "corte-final.mp4" },
            { id: "m-image", kind: "image", name: "capa.png" },
          ],
          cover: null,
          notes: [],
          scheduledFor: null,
          publishedAt: null,
          postUrl: null,
          updatedAt: new Date().toISOString(),
        },
      ],
      history: [],
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const view = render(<ClientPortalPage token="tok-123" />);
    await settle(4);

    const videoRow = view.getByRole("button", { name: /^(Ver|View) corte-final\.mp4$/ });
    await act(async () => {
      fireEvent.click(videoRow);
    });
    await settle(2);

    const modal = within(document.body).getByRole("dialog", { name: "corte-final.mp4" });
    const video = modal.querySelector("video") as HTMLVideoElement | null;
    expect(video).toBeTruthy();
    expect(video?.getAttribute("src")).toBe("/p/api/tok-123/files/m-video");
    expect(video?.controls).toBe(true);
    expect(video?.autoplay).toBe(true);
    expect(video?.muted).toBe(false);
    expect(modal.textContent).toMatch(/1 (de|of) 2/);

    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowRight" });
    });
    await settle(2);

    const imgModal = within(document.body).getByRole("dialog", { name: "capa.png" });
    const img = imgModal.querySelector("img.portal-viewer__image") as HTMLImageElement | null;
    expect(img).toBeTruthy();
    expect(img?.getAttribute("src")).toBe("/p/api/tok-123/files/m-image");
    expect(imgModal.textContent).toMatch(/2 (de|of) 2/);

    await act(async () => {
      fireEvent.keyDown(imgModal, { key: "Escape" });
    });
    await settle(3);

    expect(within(document.body).queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(videoRow);
  });
});
