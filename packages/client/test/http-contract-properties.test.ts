import { expect, test } from "bun:test";
import { createHttpApi } from "../src/api/http-client";

const ids = ["42", "ação 📨", "a/b?c#d", "x%2F+y=&"];
const baseUrl = "https://example.invalid/path";

test("04750f304b bedd4dffca: even before loading mail, attachment URLs are synchronous and encode each segment once", () => {
  for (const base of ["", baseUrl, `${baseUrl}///`]) {
    const api = createHttpApi({ baseUrl: base });
    for (const org of ids)
      for (const agent of ids)
        for (const message of ids)
          for (const index of [0, 1, 100]) {
            const url = api.mail.inboxAttachmentUrl(org, agent, message, index);
            expect(typeof url).toBe("string");
            const parsed = new URL(url, "https://web.invalid");
            expect(parsed.search + parsed.hash).toBe("");
            expect(parsed.origin).toBe(base ? "https://example.invalid" : "https://web.invalid");
            expect(
              parsed.pathname
                .split("/")
                .slice(base ? 2 : 1)
                .map(decodeURIComponent),
            ).toEqual([
              "api",
              "app",
              "organizations",
              org,
              "agents",
              agent,
              "mailbox",
              "messages",
              message,
              "attachments",
              String(index),
            ]);
          }
  }
});

test("bedd4dffca: feature groups survive promise resolution and JSON serialization without invoking API methods", async () => {
  for (const group of Object.values(createHttpApi())) {
    expect(Reflect.get(group, "then")).toBeUndefined();
    expect(Reflect.get(group, "toJSON")).toBeUndefined();
    expect(await Promise.resolve(group)).toBe(group);
    expect(JSON.stringify(group)).toBe("{}");
  }
});

// Stop at the transport boundary so the test observes exactly the outgoing request.
function capture(dmSurface?: "chrome") {
  const calls: Request[] = [];
  const stop = new Error("recorded");
  const api = createHttpApi({
    baseUrl,
    dmSurface,
    fetch: async (url, init) => {
      calls.push(new Request(url, init));
      throw stop;
    },
  });
  async function sent(call: Promise<unknown> | undefined, method: string, path: string) {
    await expect(call).rejects.toBe(stop);
    expect(calls).toHaveLength(1);
    const req = calls.pop();
    if (!req) throw new Error("missing request");
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe(`${baseUrl}/api/app/organizations/o${path}`);
    expect(req.method).toBe(method);
    if (method === "GET" || method === "DELETE") expect(req.body).toBeNull();
    return { query: Object.fromEntries(url.searchParams), body: req.body ? await req.json() : null };
  }
  return { api, sent };
}

test("afb5fd2aa7 b5200e6d0b: boot, list, tabs and agent DMs agree on the surface, and people share a single DM", async () => {
  for (const surface of [undefined, "chrome"] as const) {
    const { api, sent } = capture(surface);
    const where: Record<string, string> = surface ? { surface } : {};
    expect((await sent(api.orgs.boot?.("o"), "GET", "/boot")).query).toEqual({ ...where, summary: "1" });
    expect((await sent(api.agents.list("o"), "GET", "/agents")).query).toEqual({ summary: "1" });
    expect((await sent(api.dms.list("o"), "GET", "/dms")).query).toEqual(where);
    for (const id of ids) {
      expect((await sent(api.dms.tabs?.("o", id), "GET", `/dms/${encodeURIComponent(id)}/tabs`)).query).toEqual(where);
      for (const tabId of [undefined, crypto.randomUUID()]) {
        expect((await sent(api.dms.open("o", { agentId: id }, tabId), "POST", "/dms")).body).toEqual({
          agentId: id,
          ...where,
          ...(tabId ? { tabId } : {}),
        });
        expect((await sent(api.dms.open("o", { userId: id }, tabId), "POST", "/dms")).body).toEqual({ userId: id });
      }
    }
  }
});

test("bac74199bc: only activation sends the quoted monthly price", async () => {
  const { api, sent } = capture();
  for (const price of [0, 1, 25, 1000, undefined]) {
    expect((await sent(api.fixedIp.set("o", true, price), "PUT", "/fixed-ip")).body).toEqual(
      price === undefined ? {} : { monthlyCredits: price },
    );
    expect((await sent(api.fixedIp.set("o", false, price), "DELETE", "/fixed-ip")).body).toBeNull();
  }
});

test("2d82d2bffe: moving or resetting one sidebar item never rewrites another device's choices", async () => {
  const { api, sent } = capture();
  const move = api.orgs.setSidebarItem;
  for (const item of ["drive", "calendar", "issues", "threads"] as const)
    for (const place of ["more", "always", "auto", null] as const) {
      expect((await sent(move("o", item, place), "PATCH", "/me/sidebar")).body).toEqual({ item, place });
      expect(api.orgs.setSidebarItem).toBe(move);
    }
});

test("605ecd33e6: reads, updates and draws refer to the same block version", async () => {
  const {
    api: { artifacts },
    sent,
  } = capture();
  for (const id of ids)
    for (const version of [1, 2, 100]) {
      const path = `/blocks/${encodeURIComponent(id)}`;
      expect((await sent(artifacts.blockState("o", id, version), "GET", `${path}/state`)).query).toEqual({
        version: String(version),
      });
      const values = { id };
      expect((await sent(artifacts.setBlockState("o", id, version, values), "PUT", `${path}/state`)).body).toEqual({
        version,
        values,
      });
      expect((await sent(artifacts.drawBlock("o", id, version, id, ids), "POST", `${path}/draw`)).body).toEqual({
        version,
        name: id,
        options: ids,
      });
    }
});

test("cf43b835e4: paging adds only the cursor to the Drive filters, including root and subfolders", async () => {
  const {
    api: { artifacts },
    sent,
  } = capture();
  for (const q of ids)
    for (const folder of [undefined, { id: null }, { id: q, deep: true }]) {
      const filters = {
        q,
        folder,
        channelIds: ids,
        drafts: true,
        author: { type: "agent" as const, id: q },
        changed: true,
      };
      const first = (await sent(artifacts.list("o", filters), "GET", "/artifacts")).query;
      expect(first).toEqual({
        q,
        channelIds: ids.join(","),
        drafts: "1",
        authorType: "agent",
        authorId: q,
        changed: "1",
        ...(folder ? { folderId: folder.id ?? "root" } : {}),
        ...(folder?.deep ? { deep: "1" } : {}),
      });
      for (const cursor of ids) {
        expect((await sent(artifacts.page("o", filters, cursor), "GET", "/artifacts")).query).toEqual({
          ...first,
          cursor,
        });
      }
    }
});
