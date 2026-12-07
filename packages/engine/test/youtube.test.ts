import { afterEach, describe, expect, test } from "bun:test";
import { forgetYouTube, youtubePicture, youtubeVideo } from "../src/youtube";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);

function fakeFetch(answer: (url: string) => Response) {
  const asked: string[] = [];
  const f = (async (url: string) => {
    asked.push(url);
    return answer(url);
  }) as typeof fetch;
  return { f, asked };
}

describe("a YouTube link's card (doug-0150)", () => {
  afterEach(() => forgetYouTube());

  test("the title and channel from oEmbed, kept", async () => {
    const { f, asked } = fakeFetch(() =>
      Response.json({ title: "  Um vídeo‮\n bom  ", author_name: "Canal" }, { status: 200 }),
    );
    expect(await youtubeVideo("dQw4w9WgXcQ", { fetch: f })).toEqual({ title: "Um vídeo bom", channel: "Canal" });
    expect(await youtubeVideo("dQw4w9WgXcQ", { fetch: f })).toEqual({ title: "Um vídeo bom", channel: "Canal" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toStartWith("https://www.youtube.com/oembed?format=json&url=");
  });

  test("a video YouTube doesn't show is null, remembered for a while", async () => {
    const { f, asked } = fakeFetch(() => new Response("Unauthorized", { status: 401 }));
    expect(await youtubeVideo("aaaaaaaaaaa", { fetch: f })).toBeNull();
    expect(await youtubeVideo("aaaaaaaaaaa", { fetch: f })).toBeNull();
    expect(asked).toHaveLength(1);
  });

  test("a long title is cut, an id that isn't one is never asked", async () => {
    const { f, asked } = fakeFetch(() => Response.json({ title: "x".repeat(500) }));
    expect((await youtubeVideo("bbbbbbbbbbb", { fetch: f }))?.title).toHaveLength(200);
    expect(await youtubeVideo("../../etc", { fetch: f })).toBeNull();
    expect(await youtubePicture("bad", { fetch: f })).toBeNull();
    expect(asked).toHaveLength(1);
  });

  test("the picture from i.ytimg.com", async () => {
    const { f, asked } = fakeFetch(
      () => new Response(JPEG, { status: 200, headers: { "content-type": "image/jpeg" } }),
    );
    const got = await youtubePicture("dQw4w9WgXcQ", { fetch: f });
    expect(got?.contentType).toBe("image/jpeg");
    expect(asked[0]).toBe("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg");
  });
});
