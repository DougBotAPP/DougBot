import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import type { PlanCard, PortalBoardCard, PortalItem, PortalPipelineEntry, PortalPlan } from "../src/api/types";
import {
  filterPipeline,
  findPlanCard,
  movedInPlan,
  PORTAL_BOARD_COLUMNS,
  PORTAL_FOCI,
  PORTAL_TYPES,
  pipelineClients,
  pipelineNextPost,
  pipelineTiles,
  planCards,
  portalCalendar,
  portalCardApprovalReadiness,
  portalPhotos,
  portalPlaceAt,
  portalPostedByMonth,
  portalPostedEntriesByMonth,
  portalSendInitial,
  portalSendType,
} from "../src/lib/portal";

// 5146385b8f. A manually delivered card can have a different UTC offset from a published post.
test("a written month has one heading even when publication instants interleave at midnight", () => {
  for (let month = 1; month <= 12; month++) {
    const next = new Date(Date.UTC(2026, month, 1)).toISOString().slice(0, 10);
    const prev = new Date(Date.UTC(2026, month, 0)).toISOString().slice(0, 10);
    for (const hours of [1, 3, 7, 10, 12]) {
      const times = [
        `${prev}T23:59:00-${String(hours).padStart(2, "0")}:00`,
        `${next}T00:00:00Z`,
        `${prev}T09:00:00Z`,
        null,
        `${next}T02:00:00Z`,
      ];
      const items = times.map((publishedAt, i) => ({
        id: String(i),
        publishedAt,
        updatedAt: null,
        scheduledFor: null,
      })) as PortalItem[];
      const cards = items.map(({ id, publishedAt }) => ({ id, deliveredAt: publishedAt })) as PortalBoardCard[];
      const expected: [string | null, string[]][] = [
        [next.slice(0, 7), ["4", "1"]],
        [prev.slice(0, 7), ["0", "2"]],
        [null, ["3"]],
      ];
      expect(portalPostedByMonth(items).map((g) => [g.month, g.items.map((x) => x.id)])).toEqual(expected);
      expect(portalPostedEntriesByMonth(items, cards).map((g) => [g.month, g.entries.map((e) => e.id)])).toEqual(
        expected.map(([month, ids]) => [month, ids.flatMap((id) => [`item:${id}`, `card:${id}`])]),
      );
    }
  }
});

// 5ca5e5efd6. The optimistic drop and a server sorting by the resulting order must agree.
test("every insertion slot survives ties, adjacent integers and the finite limits of order numbers", () => {
  forAll(
    array(pick([-Number.MAX_VALUE, -2, -1, 0, 1, 1.5, 2, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE]), { max: 12 }),
    (orders) => {
      const cards = orders.map((order, i) => ({ id: String(i), order }));
      for (let slot = 0; slot <= cards.length; slot++) {
        const { order, renumber } = portalPlaceAt(cards, slot);
        const updates = new Map(renumber.map((r) => [r.cardId, r.order]));
        const placed = cards.map((c) => updates.get(c.id) ?? c.order);
        placed.splice(slot, 0, order);
        expect(Number.isSafeInteger(order)).toBe(true);
        expect(placed.every((v, i) => !i || v > (placed[i - 1] as number))).toBe(true);
      }
    },
  );
});

// ca757d9bab. A team approval waits for a send. A client approval waits for scheduling.
test("client groups partition the input in order and tile counts agree with the work behind them", () => {
  const names = ["b", "a", "__proto__", "constructor", "a-b", "a--b", "A"];
  forAll(array(tuple(pick(names), pick(PORTAL_BOARD_COLUMNS), bool, bool, int(0, 14)), { max: 100 }), (rows) => {
    const entries = rows.map(([client, stage, late, ready, d], i) => ({
      id: String(i),
      client,
      stage,
      late,
      review: ready ? { status: "approved" } : null,
      postOn: d ? `2026-01-${String(d).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00` : null,
    })) as PortalPipelineEntry[];
    const clients = pipelineClients(["quiet", "a", "a"], entries);
    expect(new Set(clients.map((c) => c.client))).toEqual(new Set(["quiet", "a", ...entries.map((e) => e.client)]));
    expect(clients.reduce((sum, c) => sum + c.entries.length, 0)).toBe(entries.length);
    for (const { client, entries: own, status } of clients) {
      expect(own).toEqual(entries.filter((x) => x.client === client));
      const times = own.flatMap((e) => (e.postOn && e.postOn >= "2026-01-05" ? [e.postOn] : [])).sort();
      expect(pipelineNextPost(own, "2026-01-05")).toBe(times[0] ?? null);
      const tiles = pipelineTiles(own);
      for (const focus of PORTAL_FOCI) expect(tiles[focus]).toBe(filterPipeline(own, { focus }).length);
      const sends = own.filter((e) => e.stage === "approved" && e.review?.status === "approved").length;
      expect(tiles.schedule + sends).toBe(own.filter((e) => e.stage === "approved").length);
      if (!tiles.adjusting && !tiles.late && sends) expect(status).toEqual({ kind: "send", count: sends });
    }
  });
});

test("calendar buckets preserve list order, then unlisted cards and loose posts only on their posting day", () => {
  forAll(array(pick(["2026-10-12", "2026-10-13", null]), { max: 100 }), (days) => {
    const cards = days.map((postOn, i) => ({ id: String(i), postOn, produceOn: postOn })) as PlanCard[];
    const plan = {
      lists: [{ cards: cards.slice(0, 3) }, { cards: cards.slice(3, 8) }],
      unlisted: cards.slice(8),
      loose: days.map((scheduledFor, i) => ({ id: String(i), scheduledFor, status: "scheduled" })),
    } as PortalPlan;
    for (const by of ["post", "produce"] as const) {
      const buckets = portalCalendar(plan, by);
      expect([...buckets.keys()]).toEqual([...new Set(days.filter((day) => day !== null))]);
      for (const [key, items] of buckets) {
        const ids = cards.filter((c) => c.postOn === key).map((c) => c.id);
        expect(items.map((x) => x.id)).toEqual(by === "post" ? ids.concat(ids) : ids);
      }
    }
  });
});

test("the first channel photo wins across display names and slugs in either order", () => {
  const name = pick(["acme", "Acme Group", "ACME", "Água", "constructor", "__proto__", "other"]);
  forAll(tuple(name, name, array(tuple(name, bool))), ([slug, display, rows]) => {
    const channels = rows.map(([name, has], i) => ({ name, icon: has ? String(i) : null }));
    expect(portalPhotos(channels)(slug, display)).toBe(
      channels.find((c) => c.icon && [slug, display.toLowerCase()].includes(c.name.toLowerCase()))?.icon ?? undefined,
    );
  });
});

// 8b3910cd2e. A reel's cover must never be uploaded in place of its video.
test("documents, cover names and attachment order agree across upload and approval", () => {
  const name = pick(["art.jpg", "capa.png", "01-COVER.jpg", "thumb.png", "v.mp4", "v2.mp4", "brief.pdf"]);
  forAll(tuple(pick(PORTAL_TYPES), array(name, { max: 16 })), ([type, names]) => {
    const files = names.map((name, i) => ({ id: String(i), name }));
    const card = { type, files, material: false, caption: "OK" };
    const videos = files.filter((f) => f.name.endsWith(".mp4"));
    const images = files.filter((f) => /\.(jpg|png)$/.test(f.name));
    const media = files.filter((f) => f.name !== "brief.pdf");
    const initial = type === "image" && videos.length === 1 && images.length <= 1 ? "reel" : type;
    const split = initial === "reel" && videos.length > 0;
    const cover = images.find((f) => f.name !== "art.jpg") ?? images[0] ?? null;
    expect(portalSendType(card)).toBe(initial);
    expect(portalSendInitial(card)).toEqual({
      type: initial,
      files: split ? videos.slice(0, 1) : media,
      cover: split ? cover : null,
    });
    expect(portalCardApprovalReadiness(card).ready).toBe(
      initial === "reel" ? split && !!cover : media.length >= (initial === "carousel" ? 2 : 1),
    );
  });
});

// 02aa6e30d6 applied the new date. 093d553c80 added explicit clearing on undo.
test("a move changes both dates together and preserves the old value when the field is omitted", () => {
  forAll(tuple(int(1, 25), int(0, 7)), ([day, hour]) => {
    const date = `2026-12-${String(day).padStart(2, "0")}T0${hour}:00`;
    const card = { id: "c", order: 0, date: null, postOn: null };
    const plan = { lists: [{ id: "l", cards: [] }], unlisted: [card] } as unknown as PortalPlan;
    const moved = movedInPlan(plan, "c", "l", 1, date);
    expect(moved.lists[0]?.cards[0]).toMatchObject({ date, postOn: date });
    expect(movedInPlan(moved, "c", null, 2).unlisted[0]).toMatchObject({ date, postOn: date });
    expect(movedInPlan(moved, "c", null, 0, null).unlisted[0]).toMatchObject({ date: null, postOn: null });
    expect(plan.unlisted[0] === card).toBe(true);
  });
});

test("lookup and drop keep the first occurrence across groups, remove duplicates and share untouched lists", () => {
  forAll(tuple(array(tuple(int(0, 3), int(0, 6), int(-2, 2)), { max: 75 }), int(0, 7), int(0, 4)), ([rows, id, to]) => {
    const cards = rows.map(([group, key, order], i) => ({
      id: String(key),
      order,
      list: String(group),
      title: String(i),
    })) as PlanCard[];
    const lists = ["0", "1", "2"].map((id) => ({ id, cards: cards.filter((c) => c.list === id) }));
    const plan = { lists, unlisted: cards.filter((c) => c.list === "3") } as PortalPlan;
    const target = to === 4 ? null : String(to);
    const key = String(id);
    const original = planCards(plan);
    const first = original.find((c) => c.id === key);
    expect(findPlanCard(plan, key)).toBe(first);
    const moved = movedInPlan(plan, key, target, 0);
    if (!first) return expect(moved).toBe(plan);
    const destination = to < lists.length ? to : lists.length;
    const result = [...moved.lists.map((l) => l.cards), moved.unlisted];
    [...lists.map((l) => l.cards), plan.unlisted].forEach((group, i) => {
      const expected = group.filter((c) => c.id !== key);
      if (i === destination) {
        expected.push({ ...first, list: target, order: 0 });
        expected.sort((a, b) => a.order - b.order);
      } else if (expected.length === group.length) {
        expect(result[i]).toBe(group);
        if (i < lists.length) expect(moved.lists[i]).toBe(plan.lists[i]);
      }
      expect(result[i]).toEqual(expected);
    });
    expect(findPlanCard(moved, key)).toBe(result[destination]?.find((c) => c.id === key));
    expect(findPlanCard(plan, key)).toBe(first);
    expect(planCards(plan)).toEqual(original);
  });
});
