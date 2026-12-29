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
    expect((await sent(api.orgs.boot?.("o"), "GET", "/boot")).query).toEqual(where);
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

test("b91c0072b7: the audit list and both exports keep the same attribution and filters across pages", async () => {
  const { api, sent } = capture();
  for (const via of ids)
    for (const waiting of [false, true])
      for (const format of ["csv", "json"] as const) {
        const input = {
          via,
          waiting,
          format,
          actorType: "person" as const,
          actorId: via,
          operation: "op",
          before: "next",
          limit: 3,
          q: `  ${via}  `,
          guardrailsOnly: !waiting,
          configOnly: waiting,
          outcome: ["failed" as const, "pending" as const],
        };
        const filters = {
          via,
          actorType: "person",
          actorId: via,
          q: via,
          outcome: "failed,pending",
          ...(waiting ? { waiting: "true", configOnly: "true" } : { guardrailsOnly: "true" }),
        };
        const url = new URL(api.orgs.auditExportUrl("o", input));
        expect(url.pathname).toBe("/path/api/app/organizations/o/audit/export");
        expect(Object.fromEntries(url.searchParams)).toEqual({ format, ...filters });
        expect((await sent(api.orgs.audit("o", input), "GET", "/audit")).query).toEqual({
          ...filters,
          operation: "op",
          before: "next",
          limit: "3",
        });
      }
});

test("bb2145b74f: the reply rule stays on one channel and agent even when turned off", async () => {
  const { api, sent } = capture();
  for (const channel of ids)
    for (const agent of ids)
      for (const on of [true, false]) {
        const path = `/channels/${encodeURIComponent(channel)}/members/agents/${encodeURIComponent(agent)}`;
        expect((await sent(api.chat.setAutoReply("o", channel, agent, on), "PATCH", path)).body).toEqual({
          autoReply: on,
        });
      }
});

test("44ddc04dda 5bdc6db20a 443166449c: control checks and takeovers agree on the screen, restart targets the browser", async () => {
  const { api, sent } = capture();
  for (const id of ids) {
    const path = `/agents/${encodeURIComponent(id)}`;
    for (const kind of [undefined, "browser", "desktop"] as const)
      for (const seat of [undefined, "shared"] as const) {
        const prefix = `${path}/${kind ?? "browser"}`;
        expect((await sent(api.browser.agentControl("o", id, kind, seat), "GET", `${prefix}/control`)).query).toEqual(
          seat ? { seat } : {},
        );
        for (const runId of [undefined, ...ids]) {
          expect(
            (await sent(api.browser.takeover("o", id, runId, kind, seat), "POST", `${prefix}/takeover`)).body,
          ).toEqual({ ...(runId ? { runId } : {}), ...(seat ? { seat } : {}) });
        }
      }
    expect((await sent(api.browser.restart("o", id), "POST", `${path}/browser/restart`)).body).toEqual({});
  }
});

test("175649fa53: each invitation gets only the proof from its own link, even when accepted concurrently", async () => {
  const api = createHttpApi({
    baseUrl,
    fetch: async (url, init) => {
      const u = new URL(url);
      expect(init.method).toBe("POST");
      expect(init.body).toBe("{}");
      expect(u.pathname).toStartWith("/path/api/app/invitations/");
      expect(u.pathname).toEndWith("/accept");
      return Response.json({
        orgId: JSON.stringify([decodeURIComponent(u.pathname.split("/").at(-2) ?? ""), ...u.searchParams]),
      });
    },
  });
  await Promise.all(
    ids.flatMap((token) =>
      [undefined, "", ...ids].map(async (mail) => {
        const { orgId } = await api.orgs.acceptInvitation(token, mail);
        expect(JSON.parse(orgId)).toEqual(mail ? [token, ["mail", mail]] : [token]);
      }),
    ),
  );
});

test("e5c76c0cc0: a card sends its optional vault choice in the same single delivery", async () => {
  const { api, sent } = capture();
  const box = { v: 1 as const, epk: "dummy", iv: "dummy", ct: "dummy" };
  for (const id of ids)
    for (const scope of [undefined, "personal", "team"] as const) {
      const vault = scope ? { scope, allAgents: false, agentIds: [id], value: "dummy" } : undefined;
      expect(
        (
          await sent(
            api.secrets.deliver("o", id, box, vault),
            "POST",
            `/secret-requests/${encodeURIComponent(id)}/deliver`,
          )
        ).body,
      ).toEqual(vault ? { box, vault } : { box });
    }
});

test("a failed feature initialization is shared by concurrent calls and a later call can load again without replaying writes", async () => {
  for (const count of [1, 2, 8]) {
    const failed = new Error("unavailable");
    let unavailable = false;
    const writes: string[] = [];
    const api = createHttpApi({
      get fetch() {
        if (unavailable) throw failed;
        return async (url: string) => {
          writes.push(url);
          return new Response(null, { status: 204 });
        };
      },
    });
    const restart = api.browser.restart;
    unavailable = true;
    const failures = await Promise.allSettled(Array.from({ length: count }, () => restart("o", "a")));
    expect(failures).toEqual(Array(count).fill({ status: "rejected", reason: failed }));
    expect(writes).toEqual([]);
    unavailable = false;
    await restart("o", "b");
    expect(writes).toEqual(["/api/app/organizations/o/agents/b/browser/restart"]);
  }
});

test("c95d59908c review actions send one request with the right body for each review", async () => {
  const { api, sent } = capture();
  const gov = api.aiGovernance;
  if (!gov) throw new Error("missing governance API");
  for (const id of ids) {
    const path = `/ai-governance/access-reviews/${encodeURIComponent(id)}`;
    expect((await sent(gov.refreshReview("o", id), "POST", `${path}/refresh`)).body).toEqual({});
    expect((await sent(gov.cancelReview("o", id), "POST", `${path}/cancel`)).body).toEqual({});
    for (const decision of ["keep", "cut"] as const) {
      const input = { itemIds: [id, ...ids], decision };
      expect((await sent(gov.decideBatch("o", id, input), "POST", `${path}/decide-batch`)).body).toEqual(input);
    }
  }
});

test("9442b663eb older incident responses and operational totals both survive loading the feature", async () => {
  for (const recentTotal of [undefined, 0, 1, 100]) {
    const operationalSummary = recentTotal === undefined ? undefined : { recentTotal, openCount: 0, windowDays: 7 };
    const body = { incidents: [], ...(operationalSummary ? { operationalSummary, operationalIncidents: [] } : {}) };
    const api = createHttpApi({
      baseUrl,
      fetch: async (url, init) => {
        expect(url).toBe(`${baseUrl}/api/app/organizations/o/ai-governance/incidents`);
        expect(init.method).toBe("GET");
        return Response.json(body);
      },
    });
    const result = await api.aiGovernance?.incidents("o");
    expect(result).toStrictEqual(body);
    expect(result?.operationalSummary?.recentTotal).toBe(recentTotal);
  }
});

test("the shared outage client lists computers and posts only the selected agents and destination", async () => {
  const { api, sent } = capture();
  expect(await sent(api.machines.outages("o"), "GET", "/machines/outages")).toEqual({ query: {}, body: null });
  for (const machine of ids)
    for (const to of ids) {
      const body = { agentIds: [...ids], target: { kind: "machine" as const, machineId: to } };
      const request = api.machines.moveAgents("o", machine, body);
      expect(await sent(request, "POST", `/machines/${encodeURIComponent(machine)}/move-agents`)).toEqual({
        query: {},
        body,
      });
    }
});
