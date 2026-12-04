import { afterEach, describe, expect, test } from "bun:test";
import { createFakeMeetingBridge } from "@dougbot/adapters";
import { actionCardOf } from "@dougbot/client/lib/action-cards";
import { pollDueMeetingSessions } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let activeServer: TestServer | null = null;
afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe("meeting bot routes (ADR doug-0126)", () => {
  test("reports unavailable when no meeting bridge is attached", async () => {
    const t = await createTestServer();
    activeServer = t;
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);

    const statusRes = await owner(`/api/app/organizations/${orgId}/meetings/status`);
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as {
      available: boolean;
      workersOnline: number;
      displayName: string;
      useLogoCamera: boolean;
    };
    expect(status.available).toBe(false);
    expect(status.workersOnline).toBe(0);
    expect(status.displayName).toBe("DougBot Notes");
    expect(status.useLogoCamera).toBe(true);

    const joinRes = await owner(`/api/app/organizations/${orgId}/meetings/join`, {
      json: { meetingUrl: "https://meet.google.com/abc-defg-hij", channelId },
    });
    expect(joinRes.status).toBe(400);
  });

  test("end-to-end settings, join, live card, STT transcription, leave, minutes doc and permissions", async () => {
    const bridge = createFakeMeetingBridge();
    const fakeSpeechFetch = (async () =>
      new Response(JSON.stringify({ text: "Alinhamento semanal: fechar entrega da sprint sexta-feira." }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const t = await createTestServer({
      meeting: bridge,
      env: { LOCAL_SPEECH_URL: "http://local-speech.test" },
      speechFetch: fakeSpeechFetch,
    });
    activeServer = t;

    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com", { role: "member" });

    // Non-admin member cannot change workspace meeting settings
    const denied = await member(`/api/app/organizations/${orgId}/meetings/settings`, {
      method: "PUT",
      json: { displayName: "Outro Nome" },
    });
    expect(denied.status).toBe(403);

    // Owner updates meeting settings with DougBot Notes branding & virtual logo camera
    const updated = await owner(`/api/app/organizations/${orgId}/meetings/settings`, {
      method: "PUT",
      json: {
        displayName: "DougBot Notes",
        useLogoCamera: true,
        speechMode: "local_only",
        platforms: { google_meet: true, microsoft_teams: true },
      },
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      available: true,
      workersOnline: 1,
      displayName: "DougBot Notes",
      useLogoCamera: true,
      speechMode: "local_only",
      platforms: { google_meet: true, microsoft_teams: true },
    });

    // Rejects invalid meeting URL
    const badUrl = await member(`/api/app/organizations/${orgId}/meetings/join`, {
      json: { meetingUrl: "https://evil.example.com/abc-defg-hij", channelId },
    });
    expect(badUrl.status).toBe(400);

    // Member joins a valid Google Meet room
    const joined = await member(`/api/app/organizations/${orgId}/meetings/join`, {
      json: {
        meetingUrl: "https://meet.google.com/jzm-zbcn-iww",
        channelId,
        title: "Daily de Produto",
      },
    });
    expect(joined.status).toBe(200);
    const joinedBody = (await joined.json()) as {
      deduplicated: boolean;
      session: { id: string; platform: string; status: string; displayName: string; title: string };
    };
    expect(joinedBody.deduplicated).toBe(false);
    expect(joinedBody.session.platform).toBe("google_meet");
    expect(joinedBody.session.displayName).toBe("DougBot Notes");
    expect(joinedBody.session.title).toBe("Daily de Produto");

    // Verify bridge received useLogoCamera=true and DougBot Notes display name
    const startedReq = bridge.started.get(joinedBody.session.id);
    expect(startedReq).toBeDefined();
    expect(startedReq?.displayName).toBe("DougBot Notes");
    expect(startedReq?.useLogoCamera).toBe(true);

    // Verify a live meeting ActionCard message was posted in #general
    const msgsRes = await member(`/api/app/organizations/${orgId}/channels/${channelId}/messages`);
    expect(msgsRes.status).toBe(200);
    const msgsBody = (await msgsRes.json()) as {
      messages: { id: string; content: string; meta?: Record<string, unknown> | null }[];
    };
    const meetingCard = msgsBody.messages.map((m) => actionCardOf(m.meta)).find((card) => card?.kind === "meeting");
    expect(meetingCard).toBeDefined();
    expect(meetingCard?.kind === "meeting" && meetingCard.meeting.sessionId).toBe(joinedBody.session.id);

    // Simulate transparency posted + active live state + audio chunk delivered by worker
    bridge.pushEvent(joinedBody.session.id, { kind: "transparency_posted", code: "abc123" });
    bridge.pushEvent(joinedBody.session.id, { kind: "state_changed", state: "live" });
    bridge.pushEvent(joinedBody.session.id, {
      kind: "participants_changed",
      participants: [{ id: "p1", name: "Ana" }],
      totalCount: 1,
    });
    bridge.pushEvent(joinedBody.session.id, {
      kind: "audio_ready",
      startMs: 0,
      endMs: 12_000,
      durationMs: 12_000,
      contentType: "audio/ogg",
      speakers: [{ name: "Ana", shareMs: 12_000 }],
      confidence: "high",
      audio: new Uint8Array(Buffer.from("OggS-fake-opus-payload")),
    });

    // Run poll loop once
    await pollDueMeetingSessions(t.engine.meetings, "test-worker", { waitSec: 0 });

    // Inspect session detail & transcript via HTTP
    const detailRes = await member(`/api/app/organizations/${orgId}/meetings/${joinedBody.session.id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      id: string;
      status: string;
      transparencyPostedAt: string | null;
      participants: { name: string }[];
      recentSegments?: { seq: number; speakerName: string; text: string }[];
    };
    expect(detail.status).toBe("live");
    expect(detail.transparencyPostedAt).toBeTruthy();
    expect(detail.participants.some((p) => p.name === "Ana")).toBe(true);
    expect(detail.recentSegments?.length).toBe(1);
    expect(detail.recentSegments?.[0]?.speakerName).toBe("Ana");
    expect(detail.recentSegments?.[0]?.text).toContain("Alinhamento semanal");

    // List sessions
    const listRes = await member(`/api/app/organizations/${orgId}/meetings`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { sessions: { id: string }[] };
    expect(listBody.sessions.some((s) => s.id === joinedBody.session.id)).toBe(true);

    // Leave meeting -> marks leaving, next poll sees worker ended event and creates Drive document
    const leaveRes = await member(`/api/app/organizations/${orgId}/meetings/${joinedBody.session.id}/leave`, {
      json: {},
    });
    expect(leaveRes.status).toBe(200);
    expect(bridge.leaveCalls).toContain(joinedBody.session.id);

    await pollDueMeetingSessions(t.engine.meetings, "test-worker", { waitSec: 0 });
    const endedRes = await member(`/api/app/organizations/${orgId}/meetings/${joinedBody.session.id}`);
    expect(endedRes.status).toBe(200);
    const ended = (await endedRes.json()) as {
      id: string;
      status: string;
      transcriptArtifactId: string | null;
    };
    expect(ended.status).toBe("ended");
    expect(ended.transcriptArtifactId).toBeTruthy();

    // Cross-org isolation: a different orgId cannot access this session, and unauthenticated requests get 401
    const crossRead = await owner(
      `/api/app/organizations/00000000-0000-4000-8000-000000000099/meetings/${joinedBody.session.id}`,
    );
    expect(crossRead.status).toBe(404);
    const anonRead = await browser(t)(`/api/app/organizations/${orgId}/meetings/${joinedBody.session.id}`);
    expect(anonRead.status).toBe(401);
  });
});
