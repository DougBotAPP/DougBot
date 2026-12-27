import { describe, expect, test } from "bun:test";
import { authServerMetadata, probeMcpServer } from "../src/connectors/oauth-mcp";

describe("oauth-mcp parallel well-known discovery", () => {
  test("authServerMetadata preserves RFC candidate priority even when lower-priority endpoint responds first", async () => {
    const aborted: string[] = [];
    const http = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      init?.signal?.addEventListener("abort", () => aborted.push(url));
      if (url === "https://auth.example.com/.well-known/oauth-authorization-server/v1") {
        await Bun.sleep(25);
        return Response.json({
          issuer: "https://auth.example.com/v1",
          authorization_endpoint: "https://auth.example.com/v1/authorize",
          token_endpoint: "https://auth.example.com/v1/token",
        });
      }
      if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
        // Lower-priority candidate finishes immediately, but must not beat the path-scoped candidate.
        return Response.json({
          issuer: "https://auth.example.com/root",
          authorization_endpoint: "https://auth.example.com/root/authorize",
          token_endpoint: "https://auth.example.com/root/token",
        });
      }
      await Bun.sleep(200);
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const meta = await authServerMetadata(
      {
        db: {} as never,
        keyWrappers: [],
        publicUrl: "https://app.example.com",
        http,
        resolveHost: async () => ["93.184.216.34"],
      },
      "https://auth.example.com/v1",
    );
    expect(meta?.issuer).toBe("https://auth.example.com/v1");
    expect(meta?.authorization_endpoint).toBe("https://auth.example.com/v1/authorize");
    expect(aborted.length).toBeGreaterThanOrEqual(1);
  });

  test("probeMcpServer keeps root scopes fallback when path-scoped protected-resource metadata has empty scopes", async () => {
    const http = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://mcp.example.com/sse") {
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="mcp"' },
        });
      }
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/sse") {
        return Response.json({
          resource: "https://mcp.example.com/sse",
          authorization_servers: ["https://auth.example.com"],
          scopes_supported: [],
        });
      }
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource") {
        await Bun.sleep(15);
        return Response.json({
          resource: "https://mcp.example.com",
          authorization_servers: ["https://auth.example.com"],
          scopes_supported: ["payments:read", "orders:read"],
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const probe = await probeMcpServer(
      {
        db: {} as never,
        keyWrappers: [],
        publicUrl: "https://app.example.com",
        http,
        resolveHost: async () => ["93.184.216.34"],
      },
      "https://mcp.example.com/sse",
    );
    expect(probe).toEqual({
      kind: "oauth",
      resource: "https://mcp.example.com/sse",
      issuer: "https://auth.example.com",
      scopes: ["payments:read", "orders:read"],
    });
  });
});
