import { describe, expect, test } from "bun:test";
import {
  youtubeEmbedUrl,
  youtubeLinkOf,
  youtubeLinksIn,
  youtubePictureUrl,
  youtubeTime,
  youtubeWatchUrl,
} from "../src/lib/youtube";

describe("a YouTube link (doug-0150)", () => {
  test("every shape of a video's address", () => {
    const id = "dQw4w9WgXcQ";
    for (const url of [
      `https://www.youtube.com/watch?v=${id}`,
      `https://youtube.com/watch?v=${id}&list=PL123`,
      `https://m.youtube.com/watch?v=${id}`,
      `https://music.youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}`,
      `https://youtu.be/${id}?si=abc`,
      `https://www.youtube.com/shorts/${id}`,
      `https://www.youtube.com/live/${id}?feature=share`,
      `https://www.youtube.com/embed/${id}`,
      `http://www.youtube.com/watch?v=${id}`,
    ])
      expect({ url, id: youtubeLinkOf(url)?.id }).toEqual({ url, id });
  });

  test("not a video: channels, playlists, other sites, odd ids", () => {
    for (const url of [
      "https://www.youtube.com/@canal",
      "https://www.youtube.com/playlist?list=PL123",
      "https://www.youtube.com/watch?v=short",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ%3Cx",
      "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
      "https://notyoutu.be/dQw4w9WgXcQ",
      "javascript:alert(1)",
      "não é endereço",
    ])
      expect({ url, link: youtubeLinkOf(url) }).toEqual({ url, link: null });
  });

  test("where it starts", () => {
    expect(youtubeLinkOf("https://youtu.be/dQw4w9WgXcQ?t=90")?.start).toBe(90);
    expect(youtubeLinkOf("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s")?.start).toBe(90);
    expect(youtubeLinkOf("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1h2m3s")?.start).toBe(3723);
    expect(youtubeLinkOf("https://www.youtube.com/embed/dQw4w9WgXcQ?start=42")?.start).toBe(42);
    expect(youtubeLinkOf("https://youtu.be/dQw4w9WgXcQ?t=abc")?.start).toBe(0);
  });

  test("in a message: once each, in order, at most three, never inside code", () => {
    const body = [
      "Olha esse https://youtu.be/aaaaaaaaaaa, e esse (https://www.youtube.com/watch?v=bbbbbbbbbbb).",
      "De novo https://youtu.be/aaaaaaaaaaa?t=5.",
      "`https://youtu.be/ccccccccccc` e ```\nhttps://youtu.be/ddddddddddd\n```",
      "https://youtu.be/eeeeeeeeeee https://youtu.be/fffffffffff https://youtu.be/ggggggggggg",
    ].join("\n");
    expect(youtubeLinksIn(body).map((l) => l.id)).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb", "eeeeeeeeeee"]);
    expect(youtubeLinksIn("nada aqui")).toEqual([]);
    expect(youtubeLinksIn(null)).toEqual([]);
  });

  test("the addresses it makes", () => {
    const link = { id: "dQw4w9WgXcQ", start: 90 };
    expect(youtubeEmbedUrl(link)).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&playsinline=1&start=90",
    );
    expect(youtubeWatchUrl(link)).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90s");
    expect(youtubeWatchUrl({ ...link, start: 0 })).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(youtubePictureUrl("o1", "dQw4w9WgXcQ", "https://x.example/")).toBe(
      "https://x.example/api/app/organizations/o1/youtube/dQw4w9WgXcQ/picture",
    );
  });

  test("its time", () => {
    expect(youtubeTime(65)).toBe("1:05");
    expect(youtubeTime(720)).toBe("12:00");
    expect(youtubeTime(3723)).toBe("1:02:03");
  });
});
