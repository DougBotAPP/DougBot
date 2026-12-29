import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(cleanup);

test("0e6b1cbe53 closing a docked approval or its preview preserves the pending decision", async () => {
  for (const id of ["ap-merge", "ap-another"]) {
    for (const preview of [false, true]) {
      const state = seedState();
      const request = state.approvals.find((a) => a.id === "ap-merge");
      const message = state.messages.find((m) => m.meta?.approvalId === "ap-merge");
      if (!request || !message) throw new Error("Missing approval fixture");
      request.id = id;
      message.meta = { ...message.meta, approvalId: id };
      const { sockets } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
      await settle(4);
      await act(async () => sockets.last().open());
      await settle(2);
      const dock = document.querySelector<HTMLElement>(".ask-dock");
      if (!dock) throw new Error("Missing dock");
      if (preview) {
        const head = dock.querySelector<HTMLElement>(".ask-dock__head");
        if (!head) throw new Error("Missing dock header");
        await act(async () => fireEvent.pointerOver(head, { pointerType: "mouse" }));
        await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
      }
      const close = preview
        ? dock.querySelector<HTMLElement>(".ask-peek__close")
        : within(dock).getByRole("button", { name: "Fechar" });
      if (!close) throw new Error("Missing close button");
      await act(async () => fireEvent.click(close));
      await settle(4);
      expect(document.querySelector(".ask-dock, .ask-peek")).toBeNull();
      expect(state.calls.filter((c) => ["approvals.approve", "approvals.refuse"].includes(c.method))).toEqual([]);
      expect(state.approvals.find((a) => a.id === id)?.status).toBe("pending");
      const card = screen().getByRole("group", { name: "Pedido de autorização" });
      expect(within(card).getByRole("button", { name: "Recusar" })).toBeTruthy();
      cleanup();
    }
  }
}, 60_000);
