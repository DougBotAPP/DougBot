import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
let capturedPrompt = "";

beforeEach(async () => {
  capturedPrompt = "";
  t = await createTestServer({
    env: { ALLOW_SIGNUP: "true" },
    reply: (req) => {
      capturedPrompt = JSON.stringify(req.messages);
      return {
        chunks: [
          "Two things since the last review:\n\n- **PR #4131** in review\n- **9 new tickets** in Linear\n\nShould we launch on the 14th?",
        ],
      };
    },
  });
});

afterEach(() => t.close());

// Minimal valid 1x1 PNG bytes for screenshot upload verification.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("floating screen pointer end-to-end against real server", () => {
  test("lists agents, opens DM, uploads cropped PNG, posts message with screen context, and receives agent reply", async () => {
    const client = browser(t);
    await signUp(client, "founder@example.com");
    const { orgId, agentId } = await seedOrg(client);

    // 1. Fetch agents (same route as pointer_targets)
    const agentsRes = await client(`/api/app/organizations/${orgId}/agents`);
    expect(agentsRes.status).toBe(200);
    const agentsJson = (await agentsRes.json()) as { agents: Array<{ id: string; name: string }> };
    expect(agentsJson.agents.some((a) => a.id === agentId)).toBe(true);

    // 2. Open/reuse DM with the agent (same route as pointer_ask)
    const dmRes = await client(`/api/app/organizations/${orgId}/dms`, {
      json: { agentId },
    });
    expect(dmRes.status).toBe(200);
    const { channelId } = (await dmRes.json()) as { channelId: string };
    expect(channelId).toBeTruthy();

    // 3. Upload cropped PNG screenshot of the pointed region
    const form = new FormData();
    form.append("channelId", channelId);
    form.append("file", new Blob([TINY_PNG], { type: "image/png" }), "screen-selection.png");
    const uploadRes = await client(`/api/app/organizations/${orgId}/artifacts/files`, {
      method: "POST",
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { id: string };
    expect(uploaded.id).toBeTruthy();

    // 4. Post question with screen context + cropped PNG attachment
    const postRes = await client(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
      json: {
        body: "what changed since last time?",
        attachments: [uploaded.id],
        screen: {
          app: "Calendar",
          bundleId: "com.apple.iCal",
          windowTitle: "December 2026",
          role: "AXGroup",
          label: "Launch review",
          text: "Launch review 11 AM to 12 PM",
          rect: { x: 420, y: 280, width: 220, height: 68 },
        },
      },
    });
    expect(postRes.status).toBe(201);
    const posted = (await postRes.json()) as { id: string; meta: { screen?: { app: string; label?: string } } };
    expect(posted.meta.screen).toMatchObject({ app: "Calendar", label: "Launch review" });

    // 5. Run the agent outbox to completion
    await t.drain();

    // Verify the model actually received the pointed screen context inside <external_data>
    expect(capturedPrompt).toContain("app: Calendar");
    expect(capturedPrompt).toContain("Launch review 11 AM to 12 PM");
    expect(capturedPrompt).toContain("external_data");

    // 6. Poll messages (same route as pointer_poll)
    const pollRes = await client(`/api/app/organizations/${orgId}/channels/${channelId}/messages`);
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as {
      messages: Array<{ id: string; author: { type: string }; body: string; meta?: { screen?: { app: string } } }>;
    };
    const userMsg = polled.messages.find((m) => m.id === posted.id);
    const agentReply = polled.messages.find((m) => m.author.type === "agent");
    expect(userMsg?.meta?.screen?.app).toBe("Calendar");
    expect(agentReply?.body).toContain("PR #4131");

    // 7. Poll agent-status (same route as pointer_poll)
    const statusRes = await client(`/api/app/organizations/${orgId}/agent-status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { agents: Array<{ agentId: string; presence: string }> };
    expect(statusJson.agents.some((a) => a.agentId === agentId)).toBe(true);
  });
});
