/**
 * The reviews a piece of text links to (`…/org/{org}/review/{review}`, what `send_for_review` answers and the agent
 * posts), in order, each once: the apps draw a card for each under the message and open it in place.
 * Kept separate from `@dougbot/client`'s video-review dictionary so Markdown and table cells never pull the review
 * copy bundle into initial signed-in screens.
 */
export function reviewLinksIn(text: string): { orgId: string; reviewId: string }[] {
  const out: { orgId: string; reviewId: string }[] = [];
  for (const m of text.matchAll(/\/org\/([0-9a-f-]{36})\/review\/([0-9a-f-]{36})(?![0-9a-z-])/gi)) {
    const [, orgId, reviewId] = m;
    if (orgId && reviewId && !out.some((r) => r.reviewId === reviewId)) out.push({ orgId, reviewId });
  }
  return out;
}
