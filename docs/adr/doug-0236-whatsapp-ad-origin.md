# doug-0236: The ad a WhatsApp lead came from

Status: accepted, 2026-12-24. This instance's own. Extends [doug-0001](doug-0001-whatsapp-numbers.md) (what a number
keeps) and [doug-0004](doug-0004-whatsapp-bridge.md) (what agents read of it).
Code: `packages/adapters/src/whatsapp.ts` (`whatsappAdOrigin`), `whatsapp-meta.ts`,
`packages/engine/src/whatsapp/inbound.ts` (`adOriginOf`), `tools.ts` (`whatsapp_ad_leads`),
`whatsapp_messages.ad_origin`.

## Context

A person who taps a click-to-WhatsApp ad writes to the number, and WhatsApp tells which ad on that message, usually the
first one alone: `contextInfo.externalAdReply` through the gateway, `referral` through Meta's Cloud API. Both adapters
read the words and dropped the rest, so nobody could say which ad a lead came from, in the CRM or in a campaign's
report, and nothing could recover it later.

## Decision

1. **Kept on the message, natively, for both providers**: `sourceType`, `sourceId`, `ctwaClid` and `campaignId`, each
   null when WhatsApp didn't tell it. On the message and not the conversation, because one person may come back through
   another ad. Only what a contact wrote one to one: never a group's, never what the number sends. The history a phone
   sends when it is linked keeps them too.
2. **Identifiers alone.** The ad's title, text, picture and addresses are not kept. Any sender can write these fields, so
   a value that doesn't look like an identifier is dropped, and so is a number too large to be exact. A preview of a
   plain link uses the same field: with no source and no click it is no ad.
3. **`campaign_id` is kept when it comes, and never made up.** Neither provider documents it: Meta names the ad
   (`source_id`), and the ad's campaign is found by that id in Meta Ads.
4. **`whatsapp_ad_leads` reads only this.** Its query selects no message's words and no contact's name, so an agent that
   feeds a CRM reads no conversation. It sees the same numbers as the other WhatsApp tools, leaves ignored conversations
   out, and pages by time.
5. **A routine on a message received gets it in its event** (`adOrigin`), so a lead can be registered as it arrives.

## Consequences

- Messages kept before this have no origin. The tool says that an empty list doesn't prove nobody came from an ad.
- The column is made at boot (`EXTRA_COLUMNS`), with an index over the few messages that have it.
- The shapes come from whatsmeow's own message definition and Meta's documentation, with tests on both. They were not yet
  seen with a real ad's click.
