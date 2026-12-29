# doug-0232: Quote a passage of a message

Status: accepted, 2026-12-23. This instance's own.

## Context

"Responder" answers a whole message. Answering two points of a long one meant copying each by hand, typing the quote
marks and finding the place in the draft again.

## Decision

1. **A quote is Markdown in the body.** A passage goes into the draft as a blockquote and nothing else is stored: every
   reader, the agents, search, WhatsApp and older apps already read `>`. The rules are one pure file for every app,
   `packages/ui/src/quote.ts`: `insertQuotes` puts the passages where the caret is, on lines of their own, and leaves
   the caret under them; inside a quote or a code block they go after it; `removeQuote` takes one out and leaves the
   comments.
2. **On the web, select and press "Citar"**: the button by the selection, the same entry in the right click (the desktop
   app's own menu too) or Ctrl/⌘+Shift+9. Only the selected words go. Lists keep their marks, code goes as inline code
   per line, and a selection over two messages makes one quote of each. It goes to the composer of the conversation it
   was selected in, so a thread's passage goes to the thread.
3. **On the phone, "Citar trecho" in a message's menu** opens its text in sentences, items and lines to tap. The native
   text gives no selection to the app, and a module that does would need a new build.
4. **Each quote in the draft has a chip with an ×** over the field, which takes out that quote alone.
5. **A name inside a quote calls nobody.** `@name`, `@everyone` and `$skill` on a quoted line are words somebody already
   said: they mention, wake and load nothing (`withoutQuotes`), on every message.

## Consequences

- A person who typed `> @name` to call somebody no longer does.
- The quote doesn't lead back to its message. A link in the draft would be in the way of the words, and finding the
  message again by its text fails once it is edited or said twice.
- On the phone the smallest passage is a sentence, an item or a line.

## Addendum, 2026-12-27

The composer, message delivery and comment notifications read mentions in prose. Inline code, fenced examples
(including an unfinished fence), Markdown links and web addresses call nobody. This also applies to names
written in full, localized mentions of everyone and explicit skill calls. A quoted channel reference can
still link to the channel.
