import { expect, test } from "bun:test";
import { feedAspect, igInitials, postActions, postProfile, showsAsPost } from "../src/lib/instagram-post";

// A design piece in a conversation is the post it becomes, the same on the web and the phone.

test("the profile: the Gestão client's handle and name, else the client named, else an Instagram user", () => {
  expect(postProfile({ account: { name: "Norte Capital", handle: "nortecapital" } }, "Usuário do Instagram")).toEqual({
    name: "Norte Capital",
    handle: "nortecapital",
  });
  expect(postProfile({ account: { name: "Aurora", handle: null } }, "Usuário do Instagram")).toEqual({
    name: "Aurora",
    handle: "Aurora",
  });
  expect(postProfile({ account: null }, "Usuário do Instagram")).toEqual({
    name: "Usuário do Instagram",
    handle: "Usuário do Instagram",
  });
  expect(igInitials("Norte Capital")).toBe("NC");
  expect(igInitials("usuário do instagram")).toBe("UD");
});

test("the post takes its first slide's shape inside Instagram's 4:5 to 1.91:1", () => {
  expect(feedAspect(1080, 1350)).toBe(0.8);
  expect(feedAspect(1080, 1920)).toBe(0.8);
  expect(feedAspect(1080, 1080)).toBe(1);
  expect(feedAspect(1920, 600)).toBe(1.91);
  expect(feedAspect(0, 0)).toBe(0.8);
});

test("a design piece with slides is a post; a video keeps its card", () => {
  expect(showsAsPost({ medium: "design", pageCount: 5 })).toBe(true);
  expect(showsAsPost({ medium: "design", pageCount: 0 })).toBe(false);
  expect(showsAsPost({ medium: "design" })).toBe(false);
  expect(showsAsPost({ medium: "video", pageCount: 0 })).toBe(false);
});

test("Aprovar right there only while it waits, someone makes the next version and no note waits to be sent", () => {
  const agent = { id: "a", name: "Rosa", handle: "rosa" };
  expect(postActions({ status: "in_review", openNotes: 0, agent, sender: null })).toEqual({
    approve: true,
    adjust: true,
  });
  expect(postActions({ status: "in_review", openNotes: 1, agent, sender: null })).toEqual({
    approve: false,
    adjust: true,
  });
  expect(postActions({ status: "in_review", openNotes: 0, agent: null, sender: null })).toEqual({
    approve: false,
    adjust: true,
  });
  expect(postActions({ status: "approved", openNotes: 0, agent, sender: null })).toEqual({
    approve: false,
    adjust: false,
  });
});
