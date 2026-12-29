import {
  confirmWaitlist,
  isAgentesCloud,
  joinPartnerWaitlist,
  joinWaitlist,
  PARTNER_ANSWER_MAX_CHARS,
  PARTNER_ANSWER_MAX_PICKS,
  WAITLIST_LOCALES,
} from "@dougbot/engine";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { apiError, errorResponse } from "../http/errors";
import { HUMAN_CHECK_HEADER } from "../http/human-check";
import { landingPageOn } from "./app/companies";
import { type AppDeps, objectBody } from "./app/context";
import { formLimit, formOk, formRefusal, landingChecks, linkErrors, linkRequest } from "./landing-forms";

const join = createRoute({
  method: "post",
  path: "/waitlist",
  tags: ["Public"],
  summary: "Join the waiting list",
  description:
    "Public, from the landing page (`LANDING_URL` or our origin, JSON only). Emails a confirmation link (double opt-in). Answers 202 whether or not the email was already on the list or confirmed. Guarded by the bot check when this server has one.",
  request: {
    body: objectBody({
      email: z.string().max(254).openapi({ example: "ana@acme.com" }),
      locale: z.enum(WAITLIST_LOCALES).optional(),
    }),
  },
  responses: {
    202: formOk("Confirmation pending"),
    400: errorResponse("Invalid email (`invalid_email`) or body (`invalid_request`)"),
    403: formRefusal,
    429: formLimit,
  },
});

const confirm = createRoute({
  method: "post",
  path: "/waitlist/confirm",
  tags: ["Public"],
  summary: "Confirm a waiting list email",
  description:
    "Public, from the landing page that the confirmation link opens (POST, so link scanners that only fetch the URL don't confirm).",
  request: linkRequest,
  responses: {
    200: formOk("Confirmed"),
    ...linkErrors,
    429: formLimit,
  },
});

const partners = createRoute({
  method: "post",
  path: "/partners/waitlist",
  tags: ["Public"],
  summary: "Join the partner program's waiting list",
  description:
    "Public, from the landing page's partner page (`LANDING_URL` or our origin, JSON only). Sending it again with the same email updates the entry; no confirmation email. `answers` holds the form's other questions, each key (`a-z0-9_`) to a text or to the options picked. Guarded by the bot check when this server has one.",
  request: {
    body: objectBody({
      email: z.string().max(254).openapi({ example: "ana@example.com" }),
      name: z.string().max(120).openapi({ example: "Ana Souza" }),
      whatsapp: z.string().max(40).openapi({ example: "+5511912345678" }),
      locale: z.enum(WAITLIST_LOCALES).optional(),
      answers: z
        .record(
          z.string().max(40),
          z.union([
            z.string().max(PARTNER_ANSWER_MAX_CHARS),
            z.array(z.string().max(100)).max(PARTNER_ANSWER_MAX_PICKS),
          ]),
        )
        .optional()
        .openapi({ example: { clients: "6-20", segments: ["health", "retail"], consent: "yes" } }),
    }),
  },
  responses: {
    202: formOk("On the list"),
    400: errorResponse(
      "Invalid email (`invalid_email`), name (`invalid_name`), WhatsApp (`invalid_whatsapp`) or body (`invalid_request`)",
    ),
    403: formRefusal,
    429: formLimit,
  },
});

/**
 * `POST /api/waitlist`, `/api/waitlist/confirm` and `/api/partners/waitlist`: the landing
 * page's calls to action. With `LANDING_URL` the landing page is its own site, so these
 * routes, and only these, answer it through CORS: JSON only, no cookies. Without it, a
 * server that shows its own landing (`/` and `/empresas`: everywhere but DougBot's own
 * servers, and the one of those with `landingPageOn`) takes the product's list from that
 * page's email field, its confirmation link opening `/empresas?lista=`; the partner list
 * stays the landing site's.
 */
export function registerWaitlist(api: OpenAPIHono, deps: AppDeps) {
  const { config } = deps;
  const landing = config.LANDING_URL ? new URL(config.LANDING_URL).origin : null;
  if (!landing && isAgentesCloud(config.PUBLIC_URL) && !landingPageOn(config)) return;
  const ownPage = `${config.PUBLIC_URL.replace(/\/+$/, "")}/empresas?lista=`;
  const check = landingChecks(deps, landing);
  if (landing) {
    const landingCors = cors({
      origin: landing,
      allowMethods: ["POST"],
      allowHeaders: ["content-type", HUMAN_CHECK_HEADER],
      maxAge: 600,
    });
    api.use("/waitlist", landingCors);
    api.use("/waitlist/confirm", landingCors);
    api.use("/partners/waitlist", landingCors);
  }
  const confirmLink = landing ? undefined : (token: string) => `${ownPage}${token}`;

  api.openapi(join, async (c) => {
    const denied = await check(c, "waitlist");
    if (denied) return denied;
    const { email, locale } = c.req.valid("json");
    // The link opens the landing page, which confirms it.
    await joinWaitlist(deps.db, { email, locale, publicUrl: config.LANDING_URL ?? config.PUBLIC_URL, confirmLink });
    return c.json({ ok: true as const }, 202);
  });

  api.openapi(confirm, async (c) => {
    const denied = await check(c, "waitlist-confirm");
    if (denied) return denied;
    if (!(await confirmWaitlist(deps.db, c.req.valid("json").token)))
      return apiError(c, 400, "invalid_token", "This link is unknown or expired. Join the list again for a new one.");
    return c.json({ ok: true as const }, 200);
  });

  if (!landing) return;
  // The launch list's checks, on buckets of its own: one list's traffic never throttles the other.
  api.openapi(partners, async (c) => {
    const denied = await check(c, "partner-waitlist");
    if (denied) return denied;
    await joinPartnerWaitlist(deps.db, c.req.valid("json"));
    return c.json({ ok: true as const }, 202);
  });
}
