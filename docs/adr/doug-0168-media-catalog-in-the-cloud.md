# doug-0168: the media catalog lives in the cloud, and every server draws it

Status: accepted. This instance's own. 2026-12-10. Extends doug-0011 and doug-0135.

## Context

The Mídia sector's models and prices already came from the Zim Mídia service (`GET /v1/catalog`), self-hosted
servers included through DougBot's relay (doug-0135 §5), ten minutes in memory. Three things still lived in this
repository and so waited for each server's update:

- **The ways in.** Which modes a model offers and what each takes (frames, references, a clip) was worked out here
  from `inputs` and `modesByQuality` with a fixed list of seven modes. A mode the service gained (a face swap, a lip
  sync) showed on no server until it updated.
- **Part of the price.** The service charges for reference pictures on some models (GPT Image, Seedream, MiniMax
  H3 past the fifth); this server priced from the base alone, so the page showed less than the service took and an
  agent's "ask above N credits" read a price without them.
- **The maker's logo**, read from the model's name, so a model named after none of the known families had none.

And when the service or the relay didn't answer, the agents lost their media tools and the page its models.

## Decision

1. **Catalog v2, additive.** `GET /v1/catalog?v=2` keeps every v1 field and adds, per model:
   - `modes`: per quality, the ways in as data (`MediaModeEntry`: the page's `id`, the service's `service` name sent
     as the request's `mode`, the slots `firstFrame`, `lastFrame`, `video`, `images`, `videos`, `audios`, the
     fallbacks `near`, and `label`/`hint` by language for a mode the apps have no words for);
   - `brand`: whose model it is, one of the logos the apps carry (`modelBrand`), read before the name;
   - `refPrices`: per quality, what each reference picture past the first `free` adds (`{ free, credits, base? }`,
     `base` an image's price before rounding, which the service rounds once with the pictures).
   The service computes `modes` from the same rules this repository used, so a v1 model reads the same both ways.
2. **The apps draw what the catalog says.** `packages/client/src/media/inputs.ts` reads `modes` first and keeps its
   rules for a catalog without them; a mode it doesn't know is drawn from its slots and named in the catalog's words
   (`mediaModeWords`); the request names the entry's `service` mode. The phone shows a new mode that takes pictures
   alone, like its own. Agents get the new mode in `generate_video`'s schema and description (`catalogModeNames`,
   `modelModes`), and the routes refuse a mode no model lists (`media.mode`).
3. **A price the catalog can't say is the service's.** `mediaPrice` and `estimateCredits` add `refPrices`; with
   reference pictures and a catalog older than v2 they answer null, and the page, the phone, the route and the tool
   ask the service's quote, as they did for a reference video. Nothing shows or gates on a price that leaves part out.
4. **Old servers see only what they can draw.** Without `?v=2` the service leaves out of `modesByQuality` the modes
   outside the original six and the models left with none. The relay keeps a catalog request's `?v=N` and nothing
   else of its query.
5. **The last catalog stays.** `mediaCatalog(zim, db)` keeps the last answer that listed models in
   `instance_media_catalog` (one row, no tenant's) and reads it when the service or the relay doesn't answer, asking
   again after a minute. Generating still needs the service; the models, prices and the agents' tools stay.

## Not done

- **A brand-new maker's logo** still ships with the apps (`public/brands/models`, `ProviderLogo`): the catalog names
  the brand, the picture is ours. A model of a maker the apps don't draw shows without a logo, as before.
- **No signature on the catalog.** It reaches a server over the same authenticated channel as the charges (HMAC to the
  service, the installation's credentials to the relay); a forged catalog would need that channel already.

## Consequences

A model, a quality, a price, a new way in or a picture-price rule is one change and one deploy in Zim Mídia; every
server, self-hosted ones included, shows it within ten minutes. What still needs a DougBot update is a slot of a new
kind (a mask, a second clip with its own place) and a maker's logo.
