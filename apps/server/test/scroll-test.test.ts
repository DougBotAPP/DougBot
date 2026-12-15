import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type Browser,
  browser,
  createTestServer,
  joinByInvitation,
  ORIGIN,
  seedOrg,
  signUp,
  type TestServer,
} from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer();
});
afterEach(() => t.close());

const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 0xff, 0xd9]);

function upload(b: Browser, path: string, fields: Record<string, string | File>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return t.app.request(path, { method: "POST", headers: { cookie: b.cookie(), origin: ORIGIN }, body: form });
}

interface ScrollTestView {
  id: string;
  url: string | null;
  offer: string;
  caption: string;
  media: string;
  summary: { answers: number; seen: Record<string, number>; recalled: number; understood: number };
}

/** The public page's calls, as a stranger's browser makes them: no cookie, no origin. */
const open = (path: string, init?: RequestInit) => t.app.request(path, init);
const tokenOf = (url: string) => url.slice(url.lastIndexOf("/f/") + 3);

test("a scroll test: a link made by hand shows only the piece, takes real answers and stops when revoked", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;

  const saved = await upload(owner, `${base}/artifacts/files`, {
    file: new File([PHOTO], "campanha-secreta-black-friday.jpg", { type: "image/jpeg" }),
    channelId,
  });
  expect(saved.status).toBe(201);
  const file = (await saved.json()) as { id: string };

  // Nothing exists before the person asks for it.
  const none = await owner(`${base}/artifacts/${file.id}/scroll-tests`);
  expect(none.status).toBe(200);
  expect(((await none.json()) as { tests: unknown[] }).tests).toEqual([]);

  // An offer is required.
  const empty = await owner(`${base}/artifacts/${file.id}/scroll-tests`, { json: { offer: "   " } });
  expect(empty.status).toBe(400);

  const made = await owner(`${base}/artifacts/${file.id}/scroll-tests`, {
    json: { offer: "20% off the first month", caption: "New season is here" },
  });
  expect(made.status).toBe(200);
  const { test: created } = (await made.json()) as { test: ScrollTestView };
  expect(created.media).toBe("image");
  expect(created.url).toContain("/f/");
  const token = tokenOf(created.url ?? "");

  // The respondent's page: the piece's kind and the caption, never the offer, the file's name or the workspace.
  const feed = await open(`/f/api/${token}`);
  expect(feed.status).toBe(200);
  expect(feed.headers.get("cache-control")).toBe("no-store");
  const feedText = await feed.text();
  expect(JSON.parse(feedText)).toMatchObject({ media: "image", caption: "New season is here" });
  expect(feedText).not.toContain("20% off");
  expect(feedText).not.toContain("campanha");
  expect(feedText).not.toContain(orgId);
  expect(feedText).not.toContain(channelId);

  // The piece's bytes, whole and in part.
  const piece = await open(`/f/api/${token}/piece`);
  expect(piece.status).toBe(200);
  expect(piece.headers.get("content-type")).toContain("image/jpeg");
  expect(piece.headers.get("content-disposition")).toBe("inline");
  expect(new Uint8Array(await piece.arrayBuffer())).toEqual(PHOTO);
  const part = await open(`/f/api/${token}/piece`, { headers: { range: "bytes=0-3" } });
  expect(part.status).toBe(206);
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(PHOTO.slice(0, 4));

  // A token that names nothing, or one of another shape, opens nothing.
  expect((await open(`/f/api/${"x".repeat(43)}`)).status).toBe(404);
  expect((await open("/f/api/short")).status).toBe(404);

  // Two people answer; the same browser answering again changes nothing.
  const answer = (body: unknown) =>
    open(`/f/api/${token}/answers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const first = await answer({
    respondent: "respondentAAAAAAAAAAAA",
    recall: "a sale on something",
    seen: "yes",
    understood: "a discount on the first month",
    dwellMs: 1800,
  });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ stored: true });
  const again = await answer({ respondent: "respondentAAAAAAAAAAAA", recall: "other", seen: "no" });
  expect(await again.json()).toEqual({ stored: false });
  expect((await answer({ respondent: "respondentBBBBBBBBBBBB", recall: null, seen: "unsure" })).status).toBe(200);
  // A bad answer is refused.
  expect((await answer({ respondent: "respondentCCCCCCCCCCCC", seen: "maybe" })).status).toBe(400);
  expect((await answer({ respondent: "respondentCCCCCCCCCCCC", seen: "yes", extra: 1 })).status).toBe(400);

  // The maker reads the answers as given and the counts made from them.
  const results = await owner(`${base}/scroll-tests/${created.id}`);
  expect(results.status).toBe(200);
  const read = (await results.json()) as {
    test: ScrollTestView;
    answers: { recall: string | null; seen: string; understood: string | null; dwellMs: number | null }[];
  };
  expect(read.test.summary).toMatchObject({
    answers: 2,
    seen: { yes: 1, no: 0, unsure: 1 },
    recalled: 1,
    understood: 1,
    medianDwellMs: 1800,
    dwellMeasured: 1,
  });
  expect(read.answers.map((a) => a.understood).sort()).toEqual([null, "a discount on the first month"].sort());

  // Someone else in the workspace neither lists nor reads nor revokes it.
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  expect([403, 404]).toContain((await ana(`${base}/scroll-tests/${created.id}`)).status);
  expect([403, 404]).toContain((await ana(`${base}/scroll-tests/${created.id}`, { method: "DELETE" })).status);

  // Revoked: the link opens nothing, the answers stay for the maker.
  const revoked = await owner(`${base}/scroll-tests/${created.id}`, { method: "DELETE" });
  expect(revoked.status).toBe(200);
  expect(((await revoked.json()) as { test: ScrollTestView }).test.url).toBeNull();
  expect((await open(`/f/api/${token}`)).status).toBe(404);
  expect((await open(`/f/api/${token}/piece`)).status).toBe(404);
  expect((await answer({ respondent: "respondentDDDDDDDDDDDD", seen: "yes" })).status).toBe(404);
  const after = (await (await owner(`${base}/scroll-tests/${created.id}`)).json()) as { test: ScrollTestView };
  expect(after.test.summary.answers).toBe(2);
});

test("a scroll test takes only pictures and videos, and stops when the file goes to the trash", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const pdf = (await (
    await upload(owner, `${base}/artifacts/files`, {
      file: new File([new TextEncoder().encode("%PDF-1.4\n%%EOF")], "brief.pdf", { type: "application/pdf" }),
      channelId,
    })
  ).json()) as { id: string };
  const refused = await owner(`${base}/artifacts/${pdf.id}/scroll-tests`, { json: { offer: "x" } });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("scroll_test.not_media");

  const photo = (await (
    await upload(owner, `${base}/artifacts/files`, {
      file: new File([PHOTO], "a.jpg", { type: "image/jpeg" }),
      channelId,
    })
  ).json()) as { id: string };
  const made = (await (
    await owner(`${base}/artifacts/${photo.id}/scroll-tests`, { json: { offer: "a free trial" } })
  ).json()) as { test: ScrollTestView };
  const token = tokenOf(made.test.url ?? "");
  expect((await open(`/f/api/${token}`)).status).toBe(200);
  expect((await owner(`${base}/artifacts/${photo.id}`, { method: "DELETE" })).status).toBeLessThan(300);
  expect((await open(`/f/api/${token}`)).status).toBe(404);
  expect((await open(`/f/api/${token}/piece`)).status).toBe(404);
});
