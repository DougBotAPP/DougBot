import { expect, test } from "bun:test";
import { atThisServer, messagePath, parseMessageLink } from "../src/message-links";

const ORG = "00000000-0000-4000-8000-000000000001";
const CH = "00000000-0000-4000-8000-0000000000c1";
const TH = "00000000-0000-4000-8000-0000000000d1";
const M = "00000000-0000-4000-8000-0000000000e1";

test("a reply links to its thread, every other message to its conversation", () => {
  expect(messagePath(ORG, { id: M, channelId: CH })).toBe(`/org/${ORG}/c/${CH}?m=${M}`);
  expect(messagePath(ORG, { id: M, channelId: CH, threadId: TH })).toBe(`/org/${ORG}/threads/${TH}?m=${M}`);
  // A thread's root opens in the channel.
  expect(messagePath(ORG, { id: TH, channelId: CH, threadId: TH })).toBe(`/org/${ORG}/c/${CH}?m=${TH}`);
});

test("only this server's permalinks parse", () => {
  const origins = ["https://agentes.example/"];
  const path = messagePath(ORG, { id: M, channelId: CH });
  expect(parseMessageLink(path)).toEqual({ orgId: ORG, messageId: M, channelId: CH, threadId: null });
  expect(parseMessageLink(`https://agentes.example${path}`, origins)?.channelId).toBe(CH);
  expect(parseMessageLink(`https://AGENTES.example/org/${ORG}/threads/${TH}?x=1&m=${M}`, origins)).toEqual({
    orgId: ORG,
    messageId: M,
    channelId: null,
    threadId: TH,
  });
  expect(parseMessageLink(`https://other.example${path}`, origins)).toBeNull();
  expect(parseMessageLink(`/org/${ORG}/c/${CH}`)).toBeNull();
  expect(parseMessageLink(`/org/${ORG}/c/${CH}?m=nope`)).toBeNull();
  expect(parseMessageLink(`/org/${ORG}/issues/${CH}?m=${M}`)).toBeNull();
  expect(parseMessageLink(`/org/${ORG}/c/${CH}/x?m=${M}`)).toBeNull();
});

test("a page of one of my workspaces is this server's, whatever address it was written with; anything else stays", () => {
  const here = "http://192.168.0.9:3000/";
  const at = (href: string) => atThisServer(href, here, [ORG]);
  expect(at(`https://agentes.example/org/${ORG}/c/${CH}?m=${M}#x`)).toBe(
    `http://192.168.0.9:3000/org/${ORG}/c/${CH}?m=${M}#x`,
  );
  expect(at(`https://agentes.example/org/${ORG.toUpperCase()}`)).toBe(
    `http://192.168.0.9:3000/org/${ORG.toUpperCase()}`,
  );
  for (const other of [
    `https://agentes.example/org/${CH}/c/${CH}`,
    `https://agentes.example/x/org/${ORG}/c/${CH}`,
    `https://me@evil.example/org/${ORG}/c/${CH}`,
    `/org/${ORG}/c/${CH}`,
    "https://agentes.example/",
    "javascript:alert(1)//org/x",
  ])
    expect(at(other)).toBe(other);
  expect(atThisServer(`https://agentes.example/org/${ORG}/drive`, here, [])).toBe(
    `https://agentes.example/org/${ORG}/drive`,
  );
});
