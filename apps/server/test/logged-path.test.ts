import { describe, expect, test } from "bun:test";
import { loggedPath } from "../src/logger";

// An unhandled error logs the request's path, and these addresses carry their credential in it.
describe("loggedPath", () => {
  test("a routine's hook, as before", () => {
    expect(loggedPath("/api/hooks/tok_123")).toBe("/api/hooks/…");
  });

  test("a WhatsApp number's hooks keep no secret", () => {
    expect(loggedPath("/api/webhooks/whatsapp/s3cr3t")).toBe("/api/webhooks/whatsapp/…");
    expect(loggedPath("/api/webhooks/whatsapp-meta/s3cr3t")).toBe("/api/webhooks/whatsapp-meta/…");
  });

  test("phone callbacks keep their id and lose their secret, also on /event", () => {
    expect(loggedPath("/api/webhooks/phone-call/call-1/s3cr3t")).toBe("/api/webhooks/phone-call/call-1/…");
    expect(loggedPath("/api/webhooks/phone-call/call-1/s3cr3t/event")).toBe("/api/webhooks/phone-call/call-1/…/event");
    expect(loggedPath("/api/webhooks/phone-verify/user-1/s3cr3t")).toBe("/api/webhooks/phone-verify/user-1/…");
  });

  test("a connector's media link keeps no token", () => {
    expect(loggedPath("/api/connector-media/tok_abc")).toBe("/api/connector-media/…");
  });

  test("links opened with no account, and a device's own addresses", () => {
    const masked = {
      "/api/connector-media/": "",
      "/api/feedback-files/": "",
      "/api/home-widgets/v1/": "/snapshot",
      "/api/app/invitations/": "/accept",
      "/api/app/push/devices/": "",
      "/api/machines/connect-links/": "",
      "/api/wallet-relay/v1/phone-hooks/call-1/": "/event",
      "/api/wallet-relay/v1/phone-verify-hooks/check-1/": "",
      "/p/api/": "/posts/1/approve",
      "/f/api/": "/answers",
      "/p/": "",
      "/f/": "",
      "/i/": "/ps",
      "/invite/": "",
    };
    for (const [before, after] of Object.entries(masked)) {
      expect(loggedPath(`${before}s3cr3t${after}`)).toBe(`${before}…${after}`);
    }
  });

  test("other paths are kept whole", () => {
    expect(loggedPath("/api/app/agents/123")).toBe("/api/app/agents/123");
    expect(loggedPath("/api/webhooks/github/ep_1")).toBe("/api/webhooks/github/ep_1");
  });
});
