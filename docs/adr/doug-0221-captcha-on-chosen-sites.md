# doug-0221: Site checks solved only where the owner said so

Status: accepted, 2026-12-22. This instance's own. Adds to the agent's browser ([0040](0040-agent-browser.md)).

## Context

An agent filling in a form stops at a CAPTCHA and hands the page to a person (`browser_ask_person`). On a site the
workspace works with every day, that is a person called again and again for one click. A paid service can answer the
check, but the check is there because the site wants a person: its terms may forbid it, an account may be blocked, and
the service learns which page the agent is on.

## Decision

1. **Off by default, and only where someone said so.** The workspace's owners and administrators turn it on and list the
   sites. An empty list is no site. The server also needs a provider's key, so with none nothing can be sent.
2. **Always a person's, whatever the list says:** signing in, signing up, a password, a code, a card, a purchase; a
   government's or a bank's site; a form that couldn't be read. The words are matched in code and err towards the person.
3. **Nothing disguises the agent.** No altered browser fingerprint, no imitated hand, no way out chosen to look like
   somebody else. A site that refuses the answer goes to a person.
4. **One try a run.** Its highest price is held before the provider is asked and settled once after. An end nobody can
   tell keeps the whole price. The month's limit starts at US$ 2 a workspace and goes to US$ 20 at most.
5. **What is kept:** the site, the kind, how it ended and what it cost (`captcha_tries`), and an audit row for each
   change of the rules and each end. Never a token, a site key or the page's address. A workspace's reset keeps the
   rows, as the month's spending is summed from them.
6. **One provider first, CapMonster Cloud,** for Turnstile and reCAPTCHA v2, behind a contract of our own
   (`CaptchaSolver`) so another can take its place. Other kinds stay a person's.
7. **Who pays, in order:** the workspace's own key, then Doug Wallet. One way is asked, once: what the first refuses never
   goes on to the next. The wallet's way needs CapMonster's written permission: its user agreement (read on 2026-12-22)
   prohibits reselling the service (§5.3), so `CAPMONSTER_API_KEY` stays unset until then and the service is offered
   nowhere. In the wallet it is `captcha`, at CapMonster's cost plus the wallet's margin: with the house key where the
   server reaches the wallet itself, else through DougBot's relay (`POST captcha/solve`). A try's highest price is held
   before the provider is asked, and only a solved one is charged. The relay refuses banks and governments again, since
   it believes no installation, and takes ten tries a minute from each.
8. **A site joins the list with the person's word** that it is theirs or allowed the automation, kept in the audit log.
   The same agreement (§6.14) names one's own sites and those with permission among the uses it allows.
9. **What the provider is sent:** the page's site and path, never its query, and the site key. Its answer passes only as
   a token of the characters tokens are made of.
10. **The computer reads the check and puts the answer back, and nothing else** (protocol 92, `browser.check`). The page is
    read in a world of its own, so its scripts can't lie to the reading: the kind, the site key, and the guarded form's
    fields and buttons, never a value. More than one check, one drawn by a script with no key to read, fields inside a
    component, or two tabs at one address go to a person. An answer goes once, within three minutes, to the check it was
    asked for on the same tab, address and key: in the check's own field and to the callback the site named. The form is
    never submitted here, and nothing runs while a person drives the browser.

## Consequences

- Here so far: the rules and the ledger (`packages/engine/src/browser/captcha-rules.ts`), the provider
  (`packages/adapters/src/captcha.ts`), the one door to it (`browser/captcha-solve.ts`), Doug Wallet's way to pay
  (`browser/captcha-wallet.ts`) and the computer's side (`apps/server/runner/browser-check.ts`). No agent can use them
  yet: the agent's tool, a workspace's own key and the screens come after, each in its own change.
- Its API was read from its public client and tried only against a fake: no real task was sent.
- A task the provider took and gave up on counts in full, since it doesn't say what that costs.
- Until then the agent's guides keep saying a CAPTCHA is a person's.
- A harmless page with one of the matched words in its address or buttons goes to a person. That is the side to err on.
