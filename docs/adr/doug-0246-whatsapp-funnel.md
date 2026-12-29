# doug-0246. A sales funnel for each WhatsApp number

Accepted, 2026-12-26. Extends [the number's access rules](doug-0001-whatsapp-numbers.md)
and [ad attribution](doug-0236-whatsapp-ad-origin.md).

A private number can receive inquiries that must stay with its people. Automatically adding every
sender to the workspace contact directory or a board would give that data a different audience.

The funnel reads one lead per conversation with an incoming message. This covers live deliveries,
history imports and addresses joined by WhatsApp. It excludes groups, ignored conversations, the
number itself and identified team members. The first known ad stays visible when the person comes
back through another ad. The messages retain every attribution. No message text is read for the funnel.

An untouched lead advances on the first successful reply. A person records the current deal on the
conversation, including the proposal, BRL cents, result and next step. A version guards concurrent
edits. Further messages leave that decision alone. A win requires an amount. Either outcome clears
the follow-up. Creating a workspace contact or a board card remains a separate choice.

The indexed due time is consumed by the existing minute worker, in the same transaction as the
inbox reminder. The notice opens the conversation and contains no customer name, proposal or
amount. Only the number's current people receive it. Moving or clearing the date resolves it.
The reminder never sends a WhatsApp message. The two columns follow the number's own boot schema.

## Stages of the number's own (2026-12-29)

Each business sells its own way, so the stages are the number's. Its configuration is one JSON value on the
number, with a version that guards concurrent edits; a number without one keeps the first six stages, whose
names follow the reader's language until someone renames them. Won and lost can be renamed but not removed:
the amount a win requires and the closing totals hang on them. The number says which stage a new contact enters
and which one the first reply moves it to. Changing them takes the permission that configures the number and
being one of its people.

Only a contact a person placed keeps its stage in the database. The others follow the configuration as it is
read, so a new entry stage needs no backfill. A stage that still holds placed contacts is removed only with
the open stage they move to, in the same transaction, and never into a closing one.

A board's lists can be copied as stages. The conversations its cards are linked to go to the stage of their
card's list, except those already won or lost. It is a copy made once: the board and the funnel do not follow
each other afterwards, since a board can have an audience the number does not.
