import { ZimMediaError } from "@dougbot/adapters";
import { setWalletService, WALLET_SERVICES, walletHistory, walletView } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiError, errorResponse } from "../../http/errors";
import { type AppDeps, described, errors, json, OrgParams, objectBody, organizationRoutes, scalar } from "./context";

const tags = ["Doug Wallet"];

const off = errorResponse("This server has no wallet (`wallet.off`)");
const unavailable = errorResponse("The wallet didn't answer (`wallet.unavailable`)");

const Price = z.object({ unit: scalar.text, credits: scalar.number });
const ServiceId = z.enum(WALLET_SERVICES);
const Service = z.object({
  id: ServiceId,
  served: described.boolean("This server (its house key) or its relay offers it."),
  on: described.boolean("The workspace hasn't switched it off."),
  paidBy: z.enum(["wallet", "own", "platform", "none"]).openapi({
    description:
      "Who pays it here: the wallet, a key of the workspace's own, the server's operator (under the platform cap), or nobody.",
  }),
  monthCredits: described.number("Credits the wallet paid for it this month (UTC)."),
  monthCalls: described.number(
    "How many calls those credits summed (generations, minutes or months: the service's own unit).",
  ),
  price: Price.nullable().openapi({ description: "What it costs, where it has a list price." }),
});
const Pack = z.object({
  id: scalar.text,
  brl: scalar.number,
  credits: scalar.number,
  highlight: scalar.optionalBoolean,
});
const View = z
  .object({
    mode: z.enum(["direct", "relay"]),
    available: described.boolean("The wallet answered now."),
    balance: scalar.nullableNumber,
    packs: z.array(Pack),
    canTopUp: scalar.boolean,
    editable: described.boolean("The person may switch services (`configure`)."),
    pricing: z.object({ creditsPerUsd: scalar.number, marginBps: scalar.number }),
    month: z.object({
      since: scalar.text,
      credits: scalar.number,
      other: z.array(z.object({ service: scalar.text, credits: scalar.number, calls: scalar.number })).openapi({
        description:
          "What the wallet paid this month under ids the services don't list (phone calls on the house voice: `phone`), so the rows sum to the total.",
      }),
    }),
    services: z.array(Service),
  })
  .openapi("Wallet");
const Topup = z.object({
  id: scalar.text,
  pack: scalar.text,
  amountBrl: scalar.number,
  credits: scalar.number,
  status: z.enum(["pending", "approved", "rejected"]),
  createdAt: scalar.text,
  approvedAt: scalar.nullableText,
});
const History = z
  .object({
    balance: scalar.number,
    ledger: z.array(
      z.object({
        id: scalar.number,
        kind: z.enum(["topup", "welcome", "reserve", "release", "adjust", "call", "ai", "usage"]),
        service: scalar.nullableText,
        credits: scalar.number,
        balanceAfter: scalar.number,
        generationId: scalar.nullableText,
        note: scalar.nullableText,
        createdAt: scalar.text,
      }),
    ),
    topups: z.array(Topup),
  })
  .openapi("WalletHistory");
const ServiceParams = OrgParams.extend({
  serviceId: z.string().openapi({ param: { name: "serviceId", in: "path" } }),
});

/**
 * Doug Wallet (docs/adr/doug-0135-doug-wallet.md §9): one prepaid wallet for every paid service that isn't an agent's
 * brain, its services switched per workspace, and its history. Top-ups stay at `POST …/media/topups`.
 */
export function walletRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const wallet = () => deps.extras?.wallet ?? null;
  const walletOff = <C extends Context>(c: C) => apiError(c, 404, "wallet.off", "This server has no wallet");
  const refused = <C extends Context>(c: C, error: unknown) => {
    if (!(error instanceof ZimMediaError)) throw error;
    deps.log?.warn("wallet call failed", { status: error.status, error: error.message });
    return apiError(c, 502, "wallet.unavailable", "The wallet isn't answering. Try again shortly.");
  };

  workspace.get(
    "/wallet",
    {
      summary: "The wallet's balance, packs, pricing and what it pays here, service by service (members)",
      responses: { 200: json(View), ...errors, 404: off },
    },
    async (c, { orgId }, userId) => {
      const w = wallet();
      if (!w) return walletOff(c);
      return c.json(await walletView(w, userId, orgId), 200);
    },
  );

  workspace.put(
    "/wallet/services/{serviceId}",
    {
      summary: "Switch one of the wallet's services on or off here",
      description:
        "Needs `configure`. An id that isn't a service is 400 `wallet.unknown_service`. Recorded in the audit log as `wallet.service_changed`.",
      params: ServiceParams,
      body: objectBody({ on: scalar.boolean }),
      responses: { 200: json(View), ...errors, 404: off },
    },
    async (c, params, userId) => {
      const w = wallet();
      if (!w) return walletOff(c);
      const { orgId, serviceId } = params;
      return c.json(await setWalletService(w, userId, orgId, serviceId, c.req.valid("json").on), 200);
    },
  );

  workspace.get(
    "/wallet/history",
    {
      summary: "The wallet's ledger and its top-ups (who manages billing)",
      responses: { 200: json(History), 502: unavailable, ...errors, 404: off },
    },
    async (c, { orgId }, userId) => {
      const w = wallet();
      if (!w) return walletOff(c);
      try {
        return c.json(await walletHistory(w, userId, orgId), 200);
      } catch (error) {
        return refused(c, error);
      }
    },
  );

  return app;
}
