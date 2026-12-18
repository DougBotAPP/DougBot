import { afterEach, describe, expect, test } from "bun:test";
import {
  drainOutbox,
  isChromeDmKey,
  isPersonAgentDmKey,
  listDms,
  listSessions,
  openDm,
  personAgentDmKey,
  postPersonMessage,
  startSession,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * The browser extension's own conversation with each agent (docs/adr/doug-0078-browser-extension.md, addendum
 * 2026-12-18): a new session there never moves the apps' conversation, and neither lists the other's.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

describe("the extension's conversation with an agent", () => {
  test("is its own: its sessions and messages stay out of the apps' DM, and each list shows only its own", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const app = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const chrome = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id }, { surface: "chrome" });
    expect(chrome.id).not.toBe(app.id);
    expect(app.dmKey).toBe(personAgentDmKey(f.owner.id, f.agent.id));
    expect(isChromeDmKey(chrome.dmKey)).toBe(true);
    expect(isChromeDmKey(app.dmKey)).toBe(false);
    expect(isPersonAgentDmKey(chrome.dmKey, f.owner.id, f.agent.id)).toBe(true);
    expect(isPersonAgentDmKey(app.dmKey, f.owner.id, f.agent.id)).toBe(true);
    // Opened again, the same one.
    expect((await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id }, { surface: "chrome" })).id).toBe(
      chrome.id,
    );
    // A DM with a person is the same everywhere.
    const withBia = await openDm(f.db, f.owner.id, f.org.id, { userId: bia.id });
    expect((await openDm(f.db, f.owner.id, f.org.id, { userId: bia.id }, { surface: "chrome" })).id).toBe(withBia.id);

    const say = async (channelId: string, body: string) => {
      await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, channelId, { body });
      await drainOutbox(f.db, f.handlers);
    };
    await say(app.id, "Resume a reunião de ontem");
    await say(chrome.id, "O que diz esta página?");

    // A new session in the extension leaves the apps' conversation where it was.
    await startSession(f.db, f.owner.id, f.org.id, chrome.id);
    expect((await listSessions(f.db, f.owner.id, f.org.id, chrome.id)).filter((s) => s.id !== null)).toHaveLength(1);
    expect((await listSessions(f.db, f.owner.id, f.org.id, app.id)).filter((s) => s.id !== null)).toHaveLength(0);

    const appList = await listDms(f.db, f.owner.id, f.org.id);
    expect(appList.map((d) => d.channelId).sort()).toEqual([app.id, withBia.id].sort());
    expect(JSON.stringify(appList)).not.toContain("O que diz esta página?");
    const chromeList = await listDms(f.db, f.owner.id, f.org.id, undefined, "chrome");
    expect(chromeList.map((d) => d.channelId).sort()).toEqual([chrome.id, withBia.id].sort());
    expect(JSON.stringify(chromeList)).not.toContain("Resume a reunião de ontem");
  });
});
