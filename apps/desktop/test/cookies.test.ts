import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (file: string) => readFileSync(join(import.meta.dir, "../src-tauri/src", file), "utf8");

// A crash report of 0.8.15 on macOS: the app aborted on the main thread in wry's `ns_window()`
// (`Option::unwrap()` on `None`), reached from Tauri's `with_webview`, which the cookie reader used every
// time the workspaces were asked. A web view out of its window at that moment took the whole app down.
test("the macOS cookie reader never goes through the web view's window", () => {
  const cookies = src("cookies.rs");
  const mac = cookies.slice(cookies.indexOf("mod mac {"));
  expect(mac).not.toContain(".with_webview(");
  expect(mac).toContain(".run_on_main_thread(");
  expect(mac).toContain("msg_send![class!(WKWebsiteDataStore), defaultDataStore]");
});

// The default store is the main window's own only while that window is built without a store of its own.
test("the main window keeps WebKit's default data store", () => {
  const window = src("main_window.rs");
  expect(window).not.toContain("data_store_identifier");
  expect(window).not.toContain(".incognito(true)");
});
