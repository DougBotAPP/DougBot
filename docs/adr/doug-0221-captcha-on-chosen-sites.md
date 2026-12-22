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
6. **One provider first, CapMonster Cloud,** for Turnstile and reCAPTCHA v2. Other kinds stay a person's.

## Consequences

- This change brings the rules and the ledger (`packages/engine/src/browser/captcha-rules.ts`). No agent can use them
  yet: the provider, the computer's side, the agent's tool and the screens come after, each in its own change.
- Until then the agent's guides keep saying a CAPTCHA is a person's.
- A harmless page with one of the matched words in its address or buttons goes to a person. That is the side to err on.
