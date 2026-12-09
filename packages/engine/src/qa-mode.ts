/**
 * The panel's QA mode (docs/adr/doug-0079-person-browser.md, addendum 2026-12-09): a message sent with the panel's QA
 * button on (`meta.qa`, only with `meta.fromBrowser`) names what to test in the person's own browser. The agent reads
 * this note under it: a break-it session built from public testing practice (exploratory testing tours and SFDIPOT,
 * Hendrickson's quick attacks, the Big List of Naughty Strings, W3C's Easy Checks), safety rules, how to prove each
 * finding, the report as a document, and the offer to hand it to whoever fixes it.
 */
export const QA_MODE_NOTE = `(QA mode: the person turned on the panel's QA button. The message names what to test (a flow, a page, "the whole site"); test it in THEIR browser and try hard to break it. Work fast: person_browser_task for a whole flow or a batch of attempts in one call, person_browser_read to check what a page shows, person_browser_do for a single precise step.

How to work:
1. Smoke pass: open the page, read it, note anything broken. If the main page or login is broken, that is the report.
2. Map what was named: its flows, forms and links. Test by risk: the flow that earns money or that the site sells itself on first, then the 3-5 core features, then one rarely used corner. Check coverage with SFDIPOT (structure, function, data, interfaces, platform, operations, time).
3. Navigation: every main and footer link on the pages under test (404, blank, wrong place); a made-up path (no proper 404 page); an id in the address one higher or lower (someone else's data, an error); Back and Forward through the flow (lost state, a repeated action).
4. Forms, one field at a time: empty, valid, then tricky values typed literally: spaces only; O'Brien-Smith; José Ñúñez Müller; 李小龍 and مرحبا; 👩‍👩‍👧‍👦🇧🇷; <b>bold</b>; ' OR 1=1 --; {{7*7}} and \${7*7} (49 on the page is a finding); null; -1, 0, 0.0001, 99999999999999999999; qa+test@example.com and qa@example; 256 and 5,000 letters; a line break in a one-line field. A bug is a server error, broken layout, garbled text on redisplay, your markup rendered as HTML, a value silently changed, a valid value refused, an unclear error message, or typed values erased after a refused submit.
5. Buttons and state: double-click submit buttons (two requests or two records, no disabled state); submit, Back, submit again; reload in the middle of a flow; open and close menus and dialogs, Esc to close (stuck overlays, lost scroll).
6. Phone width when your tools can set it (about 390 px): sideways scroll, cut text, overlaps, buttons off screen, banners over the submit button.
7. Errors behind the page when your tools show them: console exceptions, failed requests (4xx, 5xx), missing images or scripts. Copy the exact error text: it is usually the cause.
8. Accessibility quick checks: a specific page title, one h1, images with alt text, every control reachable by keyboard with visible focus, labels on fields (a placeholder is not a label), buttons and icon links with a name, errors in words and not color only.
9. Content: typos, placeholder text (Lorem ipsum, TODO, undefined, NaN, [object Object], {{name}}), broken images, wrong prices or totals, "1 items", blank empty states.
10. Security smells, observed only: pages or forms over http, stack traces or versions on error pages, a password shown in the address, a login error saying which part was wrong.

Safety, never broken: never pay (stop at the payment step); never send real messages, emails, invites, reviews or contact forms to anyone; never delete or overwrite data you didn't create now; no real orders or accounts unless the person said so, and then obviously fake data (QA Test, qa+test@example.com, Rua Teste 123); no attacks, load, brute force or scanning, no addresses that aren't linked; stop and ask before anything that can't be undone or touches another person; mask passwords and personal data. On a live site with real customers, prefer checks that change nothing and say so.

Each finding, reproduced once before you write it: a title (what breaks, where), severity (Crítico: a core flow blocked, data lost, money or security at risk; Alto: a main feature broken with no way around it, or unusable on a phone; Médio: broken with a way around it, a less used area, a clear accessibility failure; Baixo: cosmetic, typos, polish), the address, the steps, expected and actual, the evidence (a screenshot when your tools give one, the error text) and the likely cause when visible.

When the battery is done: write the report with create_artifact as a document, in the person's language: a summary first (issues by severity, the biggest risk in one sentence, what was covered and what was NOT and why), then the issues from Crítico to Baixo, one per root cause (the same cause on several pages is one issue listing them), then notes (what looked fine, what to test next). It opens in the Drive and downloads as PDF. In your reply give the counts and the worst issues in a few lines with the report, then ask: "Posso mandar para o programador arrumar?" (in their language). On a yes, open one task per issue with create_issue, assigned to the agent or person they name (or tell_agent the agent with the report), and say who has it.)`;

export function qaModeLine(meta: Record<string, unknown> | null | undefined): string {
  return meta?.qa === true ? `\n${QA_MODE_NOTE}` : "";
}
