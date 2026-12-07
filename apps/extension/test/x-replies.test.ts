import { describe, expect, it } from "bun:test";
import { cleanXReply, mentionsDougBot, xPostUrl, xReplyBody, xReplyPage } from "../src/x-replies";

const post = (handle: string, id: string, text: string) => ({
  author: handle.toUpperCase(),
  handle,
  text,
  url: `https://x.com/${handle}/status/${id}`,
});

describe("replies on X (docs/adr/doug-0148-x-replies.md)", () => {
  it("knows a mention of DougBot's account, never a longer handle, an e-mail or another account", () => {
    expect(mentionsDougBot("@dougbotapp summarize this")).toBe(true);
    expect(mentionsDougBot("hey @DougBotApp, translate")).toBe(true);
    expect(mentionsDougBot("@alice @dougbotapp\nexplain")).toBe(true);
    expect(mentionsDougBot("@dougbotappfan nice")).toBe(false);
    expect(mentionsDougBot("mail me at me@dougbotapp.com")).toBe(false);
    expect(mentionsDougBot("@openbot_ summarize this")).toBe(false);
    expect(mentionsDougBot("dougbot summarize")).toBe(false);
    expect(mentionsDougBot("@dougbot summarize this")).toBe(false);
  });

  it("keeps only a post's address on x.com, from X's own addresses", () => {
    expect(xPostUrl("/OpenBot_/status/2128851717991129307")).toBe("https://x.com/OpenBot_/status/2128851717991129307");
    expect(xPostUrl("https://twitter.com/a/status/1/photo/1")).toBe("https://x.com/a/status/1");
    expect(xPostUrl("https://mobile.x.com/a/status/12?s=20")).toBe("https://x.com/a/status/12");
    expect(xPostUrl("https://evil.example/a/status/1")).toBeNull();
    expect(xPostUrl("https://x.com/home")).toBeNull();
    expect(xPostUrl(42)).toBeNull();
  });

  it("takes a reply only with its ask and the post it answers, cut to size", () => {
    expect(cleanXReply({ ask: "summarize", posts: [post("a", "1", "hi")] })).toBeNull();
    expect(cleanXReply({ ask: "@dougbotapp summarize", posts: [] })).toBeNull();
    expect(
      cleanXReply({ ask: "@dougbotapp summarize", posts: [{ handle: "a", url: "https://x.com/home" }] }),
    ).toBeNull();
    const many = Array.from({ length: 12 }, (_, i) => post("a", String(i + 1), "x".repeat(5_000)));
    const reply = cleanXReply({ ask: " @dougbotapp summarize this ", posts: many });
    expect(reply?.ask).toBe("@dougbotapp summarize this");
    expect(reply?.posts).toHaveLength(8);
    expect(reply?.posts[7]?.url).toBe("https://x.com/a/status/12");
    expect(reply?.posts[0]?.text).toHaveLength(4_000);
    expect(
      cleanXReply({ ask: "@dougbotapp hi", posts: [{ ...post("a", "1", "t"), handle: "bad handle!" }] }),
    ).toBeNull();
  });

  it("writes the message as the panel shows it: the ask, the post quoted and its link", () => {
    const reply = {
      ask: "@dougbotapp summarize this",
      posts: [post("root", "1", "the start"), post("OpenBot_", "2", "OpenBot is now on Apple Watch.\nTry it.")],
    };
    expect(xReplyBody(reply, "Link to the post:")).toBe(
      "@dougbotapp summarize this\n\n> OpenBot is now on Apple Watch.\n> Try it.\n\nLink to the post: https://x.com/OpenBot_/status/2",
    );
    const page = xReplyPage(reply);
    expect(page.url).toBe("https://x.com/OpenBot_/status/2");
    expect(page.text.indexOf("the start")).toBeLessThan(page.text.indexOf("Apple Watch"));
    expect(xReplyBody({ ask: "@dougbotapp what?", posts: [post("a", "3", "")] }, "Link:")).toContain("> @a");
  });
});
