import { expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { desktopEventScript, onDesktopEvent } from "../src/desktop-events";

test("a page that knows DougBot's name hears the desktop app once; one that knows only the older still hears it", () => {
  let heard = 0;
  const off = onDesktopEvent(window, "server-recovered", () => heard++);
  // The script a desktop app runs: the new name, then the older one only if nobody took the new.
  new Function(desktopEventScript("server-recovered"))();
  expect(heard).toBe(1);
  // A desktop app from before doug-0209 sends only the older name.
  window.dispatchEvent(new Event("agentes:server-recovered"));
  expect(heard).toBe(2);
  off();
  new Function(desktopEventScript("server-recovered"))();
  expect(heard).toBe(2);

  // A site from before doug-0209 listens only to the older name: the desktop app's script still reaches it.
  let older = 0;
  const listen = () => older++;
  window.addEventListener("agentes:window-visibility", listen);
  new Function(desktopEventScript("window-visibility"))();
  window.removeEventListener("agentes:window-visibility", listen);
  expect(older).toBe(1);
});
