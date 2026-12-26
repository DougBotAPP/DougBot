import { randomBytes } from "node:crypto";
import type { Config } from "@dougbot/config";
import { z } from "zod";

export type TunnelRef = { installation: string; hostname: string; tunnelId: string | null; alias?: string };

export interface TunnelProvider {
  connect(ref: TunnelRef, port: number): Promise<{ id: string; token: string }>;
  remove(ref: TunnelRef): Promise<void>;
  connected(tunnelId: string): Promise<boolean>;
}

export class TunnelCapacityError extends Error {}

const tunnel = z.object({ id: z.uuid(), name: z.string() });
const record = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  name: z.string(),
  type: z.string(),
  content: z.string(),
  proxied: z.boolean(),
});
const response = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

export function cloudflareTunnels(config: Config, http: typeof fetch = fetch): TunnelProvider {
  const tunnels = `/accounts/${config.CLOUDFLARE_ACCOUNT_ID}/cfd_tunnel`;
  const dns = `/zones/${config.CLOUDFLARE_TUNNEL_ZONE_ID}/dns_records`;
  const call = async (path: string, method = "GET", body?: object): Promise<unknown> => {
    const result = await http(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${config.CLOUDFLARE_TUNNEL_API_TOKEN}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    const parsed = response.safeParse(await result.json().catch(() => null));
    if (!result.ok || !parsed.success || !parsed.data.success) {
      if (
        result.status === 429 ||
        parsed.data?.errors?.some(({ message }) => /quota|limit exceeded|maximum number/i.test(message))
      ) {
        throw new TunnelCapacityError();
      }
      throw new Error("Cloudflare could not complete the tunnel request");
    }
    return parsed.data.result;
  };
  const find = async (ref: TunnelRef) => {
    const name = `dougbot-${ref.installation}`;
    const found = z
      .array(tunnel)
      .parse(await call(`${tunnels}?is_deleted=false&name=${name}`))
      .find((item) => item.name === name);
    if (found && ref.tunnelId && found.id !== ref.tunnelId) throw new Error("Tunnel ownership mismatch");
    return { name, found };
  };
  const records = async (hostname: string) =>
    z
      .array(record)
      .parse(await call(`${dns}?name=${encodeURIComponent(hostname)}`))
      .filter((item) => item.name === hostname);
  const owned = (item: z.infer<typeof record>, id: string) =>
    item.type === "CNAME" && item.content === `${id}.cfargotunnel.com`;
  return {
    async connect(ref, port) {
      const { name, found } = await find(ref);
      const hosts = ref.alias ? [ref.hostname, ref.alias] : [ref.hostname];
      const { id } =
        found ??
        tunnel.parse(
          await call(tunnels, "POST", {
            name,
            config_src: "cloudflare",
            tunnel_secret: randomBytes(32).toString("base64"),
          }),
        );
      await call(`${tunnels}/${id}/configurations`, "PUT", {
        config: {
          ingress: [
            ...hosts.map((hostname) => ({
              hostname,
              service: `http://127.0.0.1:${port}`,
              originRequest: { httpHostHeader: hostname },
            })),
            { service: "http_status:404" },
          ],
        },
      });
      const token = z
        .string()
        .min(1)
        .parse(await call(`${tunnels}/${id}/token`));
      await Promise.all(
        hosts.map(async (hostname) => {
          const existing = await records(hostname);
          if (existing.length === 0) {
            await call(dns, "POST", {
              type: "CNAME",
              name: hostname,
              content: `${id}.cfargotunnel.com`,
              proxied: true,
              ttl: 1,
            });
          } else if (!existing.every((item) => owned(item, id) && item.proxied)) {
            throw new Error("This name already has a different DNS record");
          }
        }),
      );
      return { id, token };
    },
    async remove(ref) {
      const { found } = await find(ref);
      const id = found?.id ?? ref.tunnelId;
      if (!id) return;
      const hosts = ref.alias ? [ref.hostname, ref.alias] : [ref.hostname];
      await Promise.all(
        hosts.map(async (host) => {
          const items = await records(host);
          await Promise.all(items.filter((item) => owned(item, id)).map((item) => call(`${dns}/${item.id}`, "DELETE")));
        }),
      );
      if (!found) return;
      await call(`${tunnels}/${id}/connections`, "DELETE");
      await call(`${tunnels}/${id}`, "DELETE");
    },
    async connected(id) {
      const clients = z
        .array(z.object({ conns: z.array(z.object({ is_pending_reconnect: z.boolean().optional() })).nullish() }))
        .parse(await call(`${tunnels}/${id}/connections`));
      return clients.some(({ conns }) => conns?.some((connection) => !connection.is_pending_reconnect));
    },
  };
}
