import { expect, test } from "bun:test";
import type { ConnectorDef, CustomServer } from "@dougbot/client";
import { connectedItems } from "@dougbot/client/lib/connected";
import { connectionOf, galleryTiles } from "../../src/features/connectors/logic";

function def(id: string, available = true, soon = false): ConnectorDef {
  return {
    id,
    label: id,
    description: "",
    kind: "remote_mcp",
    category: "dev",
    auth: ["oauth"],
    oauthConfigured: true,
    available,
    soon,
    serverUrl: `https://${id}.example/mcp`,
    iconUrl: null,
    brandColor: null,
    scopes: [],
    tools: [],
  };
}
function server(id: string, i: number): CustomServer {
  return {
    id: String(i),
    label: id,
    serverUrl: `https://${id.toUpperCase()}.example/mcp/`,
    tools: [],
    authType: "oauth",
    createdAt: String(1000 + i),
    reviewedAt: null,
  };
}

test("95916d0355: a listed service connected by address opens once and keeps the oldest connection", () => {
  for (const size of [1, 5, 50])
    for (const count of [0, 1, 3]) {
      const list = Array.from({ length: size }, (_, i) => def(`s${i}`, i % 3 === 0, i % 3 === 1));
      const servers = list
        .flatMap(({ id }, i) => (i % 2 === 0 ? Array.from({ length: count }, (_, j) => server(id, i * count + j)) : []))
        .reverse();
      const items = connectedItems([], servers, list);
      const tiles = galleryTiles(list, items);
      expect(tiles.map((r) => r.def.id).sort()).toEqual(list.map((r) => r.id).sort());
      for (const { def: d, connected, opens, locked } of tiles) {
        const i = list.indexOf(d);
        const known = count > 0 && i % 2 === 0;
        expect(connected).toBe(known);
        expect(opens).toBe(known || d.available);
        expect(locked).toBe(Boolean(d.soon) && !known);
        expect(connectionOf(d, items)?.id).toBe(known ? String(i * count) : undefined);
      }
      expect(tiles.map((r) => r.opens)).toEqual(tiles.map((r) => r.opens).sort((a, b) => Number(b) - Number(a)));
    }
});

test("one catalog pass reads each connected definition at most once regardless of catalog size", () => {
  for (const size of [8, 128, 512]) {
    const list = Array.from({ length: size }, (_, i) => def(`s${i}`));
    let reads = 0;
    const items = connectedItems(
      [],
      list.map((d, i) => server(d.id, i)),
      list,
    ).map((item) => ({
      ...item,
      get def() {
        reads++;
        return item.def;
      },
    }));
    expect(galleryTiles(list, items).every((x) => x.connected)).toBe(true);
    expect(reads).toBeLessThanOrEqual(size);
  }
});

test("a short filtered gallery need not scan thousands of connections after the last hit", () => {
  for (const n of [0, 1, 5]) {
    const list = Array.from({ length: 2000 }, (_, i) => def(`s${i}`));
    let reads = 0;
    const items = connectedItems(
      [],
      list.map((d, i) => server(d.id, i)),
      list,
    ).map((item) => ({
      ...item,
      get def() {
        reads++;
        return item.def;
      },
    }));
    const visible = galleryTiles(list.slice(0, n), items);
    expect(visible).toHaveLength(n);
    expect(visible.every((x) => x.connected)).toBe(true);
    expect(reads).toBeLessThanOrEqual(n * n);
  }
});
