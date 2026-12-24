# 0273. Requests read by what matters to decide, and nothing counts down on them

- Status: Accepted. Amended 2026-12-02: no card or list shows the values a request runs with (addendum). Amended
  2026-12-03: a request in a conversation is its message's card, with one time, and folds once decided (addendum)
- Date: 2026-12-01
- Code: client `lib/approval-words.ts` (`approvalTitle`, `approvalDoing`, GitHub titles), `lib/approval-review.ts`
  (`approvalPlace`, `whereOnCard`, `approvalDetail`, `approvalChange`, `approvalWarning`), `lib/approval-kind.ts`
  (`approvalTraits`, `approvalEndedAt`), `lib/sites.ts` (`siteName`), `lib/agent-computer.ts`;
  ui `components/Message.tsx` (`cardHead`), `components/RunPixels.tsx`;
  web `components/RequestCard.tsx` (`heading`, `warning`, "Ver tudo", `RequestHead`, `RequestHeadContext`,
  `RequestResult`), `ApprovalAsk.tsx` (preserving `doug-0131` inline draft editing and `DougApprove` peek),
  `BackgroundWork.tsx`, `RightHandApprovalsCard.tsx`, `ChatCards.tsx` (`SecretCard`), `request-card.css`,
  `over-pages.css` (cards as bubbles), `chat/looks.css`, `vault/VaultSave.tsx`, `ActionCard.tsx`,
  `browser/BrowserHandoffCard.tsx`, `ComputerDialogModal.tsx`, `NotificationParts.tsx`, `pages/NotificationsPage.tsx`,
  `pages/HomePage.tsx`, `pages/ApprovalsPage.tsx`, `pages/ChannelPage.tsx`;
  phone `features/chat/asks.tsx` (`AskCard`, `WhereLine`, `AskResult`), `features/chat/look.ts` (`BubbleHeadContext`),
  `features/chat/MessageRow.tsx` (`askOnly`, `askAlone`), `features/chat/cards.tsx`, `features/chat/SecretCard.tsx`,
  `features/shared/SiteIcon.tsx`, `features/vault/logic.ts`, `features/vault/parts.tsx`,
  `features/approvals/{logic.ts,parts.tsx,ApprovalSheet.tsx,RequestScreens.tsx,when-asks.tsx}`, routes
  `app/(app)/approval-details/[id].tsx`, `approval-text/[id].tsx`, `features/activity/{ActivityScreen.tsx,logic.ts}`,
  `features/shared/WaitingCard.tsx`, `features/ai/OfferApprovals.tsx`, `features/agents/ProposalCard.tsx`,
  `features/browser/{BrowserCard.tsx,HandoffCard.tsx}`, `features/computer/AgentScreen.tsx`, `features/chats/waiting.ts`;
  tests `packages/client/test/approval-review.test.ts`, `packages/ui/test/run-marks.test.tsx`, `apps/web/test/*`,
  `apps/mobile/test/features/approval-{review-phone,card-fold}.test.ts`

## Context

An approval card led with who asked and the kind of request, and the action came as the tool's words with its
repository ("Alterar PR em org/repo"). What the agent would write, the one thing worth reading before deciding, was
behind "Ver …". A production warning could fire falsely: any parameter value containing `"prod"`, including the PR's
own body text, triggered it. Every request (approvals, secrets, a proposed agent, help in the agent's browser)
carried a fuse burning down to its expiry and "23 h to decide" — urgency where the reader only needs to read and
decide. The secret request's card explained encryption and transport and offered Personal/Team scope, agent access
picking, and an editable username on a card whose agent is already the one that asked.

## Decision

1. **An approval reads in the order it is decided**: what it does with its object as the title ("Atualizar descrição
   do PR #128", "Comentar na issue #45", "Fazer merge do PR #42"), where it acts (the service's mark at text size and
   the place, "Abrir no GitHub" for a PR), the agent's why in three lines at most, the one true warning (`production` in
   red `--danger` / `c.danger`, external/irreversible/revert in amber, unsent draft quiet), the text it will write when
   it writes one (preserving inline draft editing from `doug-0131`), then Aprovar and Recusar ("Recusar" / "Recusar
   todos" replaces "Agora não" on approval and secret requests).
2. **Production comes strictly from the action or an explicit environment parameter** (`ENV_KEYS` matching
   `/^prod(uction)?$/i`), never from substrings inside arbitrary text such as a PR body or message. Only production
   uses the red danger treatment; non-production warnings stay amber or quiet.
3. **The rest is a step away**: on the web "Ver tudo" opens the exact parameters in the card and the Inbox/Approvals
   panel keeps full details in its own pane; on the phone "Ver pedido ›" opens the request's sheet, and from it "Detalhes
   do pedido ›" (exact parameters, exact call, origin, who decides, and "Vale até …") and "Ver texto inteiro ›" push
   dedicated screens (`approval-details/[id]`, `approval-text/[id]`).
4. **Decided, a card shrinks** to its title, who decided, and when (with any reason or post-decision action underneath).
5. **Nothing counts down on any request**: no fuse (`ExpiryFuse` / `RequestFuse` / `ExpiryLine` / `ApprovalFuse`), no
   time left, no urgent color on cards, request screens, Inbox, Notifications, Home, Activity rows, or browser/computer
   status banners. Rows show when the request arrived; request details show "Vale até …" (`approvals.review.deadline`);
   expired requests still read as expired, and server expiration is unchanged. (`apps/mobile/src/sky/Fuse.tsx` remains
   only for the server-reconnect timer in `ServerDown.tsx`.)
6. **A secret request's card says only what the person needs**: what is asked as the title, where only when it is a
   place the reader knows (a site with an inline `SiteIcon` mark, a file path, or a suggested account), the field,
   and one checked-by-default line *"Salvar em Senhas e acessos para \<agente\>"*: kept personally for the asking agent,
   preserving any agent-suggested username; sharing or editing happens afterwards in Senhas e acessos. No note on
   encryption or transport.
7. **Activity and notification rows say what the agent wants to do**: the agent's name over `"Quer atualizar …"`.

## Consequences

- A request is decided from its card without opening details in the common case, and every card is shorter.
- Team sharing of a new secret is done in Senhas e acessos after delivery rather than inline on the secret card.
- Request countdown primitives (`ExpiryFuse`, `ExpiryLine`, `ApprovalFuse`, `handoffTimeLeft`, `handoffFuse`,
  `waitingMinutes`, `minutesLeft`, `fuseRemaining`) are removed.

## Addendum (2026-12-02): no card or list shows the values a request runs with

Where a request is listed with others (a card of several requests, the right hand's digest, an approvals list), the line
under its title says where it acts by the card's rule (`whereOnCard`): a connector's place in words that the title
doesn't already say ("acme/loja"), else its service's name; an email, to whom and its subject. One shared helper writes
that line for web and phone (`approvalDetail`), and never prints raw tool parameters (`owner=acme` or labeled key/value
pairs) on cards or list rows; exact parameters live behind "Ver tudo" / "Detalhes do pedido".

## Addendum (2026-12-03): a request in a conversation is its message's card, with one time, and folds once decided

Approval and secret request cards read consistently on web and phone:

1. **No kind line on approvals.** "Pede sua aprovação" and its shield leave single and grouped approval cards: the
   title states what is asked. Where it acts follows the title only for connectors (service mark at text size before the
   place, or service name when it has no mark); a mailbox's "from" line stays in request details.
2. **One time.** Waiting cards display when the request was asked; decided cards display when it was decided (`"Aprovado
   por você · 10:30"`, clock alone on the same day). Expired or canceled ahead requests date by `approvalEndedAt`.
   Request-only messages carry that time inside the card (`RequestHeadContext` on web, `BubbleHeadContext` in mobile
   `features/chat/look.ts`) so the message header omits its own timestamp.
3. **Decided, it folds** to its title and a single result line in its state's color (`ok` green when approved/delivered,
   `danger` red when refused/declined, muted when canceled or expired), with reason notes and post-decision actions
   underneath. Items on grouped approval cards fold identically.
4. **Other deciders appear where buttons would be** (`"Esperando Rui"`), not in the card's header line.
5. **No hairline over the decision** on single-request cards.
6. **In the bubbles look, a request-only message is its own bubble**: adopting bubble fill, corners, and width, leading
   with the author name (where the look shows names) and asked time on its top row, and hiding the row's separate header
   (`Message` `cardHead` on web; `askAlone` + `agentFrame` in mobile `MessageRow`). On web, unlayered card bubble rules
   in `over-pages.css` override layered styles cleanly (`cascade-layers-css.test.ts`).

## Addendum 2026-12-08: a secret's why is read whole

A secret request's why is not cut at three lines, on the web (`.rq[data-ask-kind="secret"] .rq__why`) or the phone
(`AskCard`'s lead for `kind: "secret"`). It is the only place that says what the password or code unlocks (a payment's
amount, which account), and `request_secret` already caps it at 300 characters. An approval's why keeps the three
lines. The site the server adds in brackets at the end of the why (for a notification or a push, which show only the
why) is left out on the card, which names the site under its title (`secretPurpose` in
`packages/client/src/lib/secret-requests.ts`). A code's boxes (`CodeInput`) keep the kit's radius in the glass instead of
the one-line field's pill, which drew them as ovals.

## Addendum (2026-12-24): once settled, a request leaves the conversation

In calm chat an approval that was refused, or approved with its action done, is no longer drawn in the conversation
(docs/adr/doug-0046-conversation-without-technique.md, addendum 2026-12-24). The folded form of point 3 above still
holds for what stays: a request that expired, failed, is still running or is scheduled ahead, a card with another
request still open, and every decided card when the person shows the agents' steps.
