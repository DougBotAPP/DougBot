# doug-0163: The agent picker at the phone's edge

Status: accepted (2026-12-09). This instance's own; beside "Trocar de conversa" (holding a conversation's pill,
`ConversationSwitcher.tsx`).

## Context

Going from one agent to another on the phone took three steps: back to Conversas, find the agent, open its DM. Holding
the pill opens "Trocar de conversa", a sheet with every conversation and a search, which is the right tool for a
channel or a person, but slow for the few agents someone talks to all day. The owner approved a prototype where the
phone's black frame reaches into the screen as a wheel of agents, worked with one finger.

## Decision

1. **Where.** In an agent's DM (not its threads, not a peek), a strip of the screen's right edge, between the bar and
   the composer (and above the keyboard), takes a pull to the left. Every other conversation keeps the edge as it was.
2. **One finger.** Pull left from the edge: a black pill grows out of the frame at the finger's height, joined to it by
   concave fillets, so it reads as the frame itself. Without lifting, up and down turns the wheel. Pushing back right
   closes it, and so does letting go (after 1 s), or a tap anywhere else. A tap on an agent turns to it. The agent in
   the middle when it closes opens in place, with no toast (the header already names the agent); its DM is
   made first when it has none (`dms.open`). The swap is near instant: it starts 90 ms after the pill starts closing
   (`PICK_AFTER_MS`), and the conversation of the agent in the wheel's middle, and of its neighbours when it opens, is
   loaded while the wheel turns (`onNear`), so the pick opens it from memory.
3. **Which agents.** The workspace's agents the person sees (`useHiddenAgents`). Their order is item 9's (until
   15 December 2026: the right hand first, then the directory's order).
4. **Drawing.** One Skia path for the pill (`edgePath`), Reanimated springs for its width, height and the wheel, all on
   the UI thread; the rules are plain numbers in `apps/mobile/src/features/chat/edge-picker.ts`, held by
   `apps/mobile/test/edge-picker.test.ts`, and the component is `EdgePicker.tsx`. The frame is black in both themes,
   with a hairline in the dark one. A selection tap marks each agent passing the middle.
5. **Android.** Gesture navigation makes a swipe in from either side the system's back. While the picker shows, a strip
   of the right edge is kept from it (`systemGestureExclusionRects`, through the local module `modules/edge-swipe`),
   at most 200dp tall, the most Android honors per edge. The left edge stays the back gesture. A build made before the
   module has no strip kept and the edge stays the system's.
6. **A tap opens it too.** The strip shows a handle at its middle, 4 by 44 points, at least 3:1 on the
   conversation's ground in both themes. A tap on it opens the pill at the finger's height and holds it for
   `TAP_HOLD_MS` (4 s), so the next touch turns the wheel and a tap picks. A tap is never the system's back, so the
   picker opens on any Android phone, whatever its maker does with the edge's swipe. A touch on the strip that slides
   up or down (`SLIDE_OPEN`, 10 points, more than sideways) opens the pill where the finger is and turns the wheel
   with the same finger; letting go picks. The system's back answers only a swipe inward, so this one-finger way
   works on every phone too. (Addendum 2026-12-10: on a real Android phone
   the faint handle went unseen and the pull didn't open the picker.)
7. **Anywhere, and where the eye reads it (addendum 2026-12-10, from the owner's screen recording).** The thin strip
   was hard to hit ("só quando eu vou muito na borda"), the pill opened under the thumb, it opened and closed too fast,
   and the swap of conversations was a cut. So:
   - A swipe to the left anywhere over the messages opens the pill and the same finger turns it (`screenSwipeOpens`,
     `SCREEN_OPEN` 18 points, mostly sideways). Nothing else in a conversation answers a leftward swipe: a reply is a
     swipe to the right, the way back starts at the left edge, and Android's back starts at the screen's edge, so it
     works on every phone. A scroll, a swipe right or a scroller inside a message (its touch slop is shorter) takes the
     touch first (`screenSwipeFails`). The picker wraps the conversation (`EdgePicker` `children`, `on`), so turning it
     on or off never remounts the screen.
   - The pill opens at `PILL_AT` (42%) of the room between the bar and the composer, wherever the finger is
     (`pillHome`).
   - Softer springs, a longer bump (`CLOSE_BUMP_MS` 260) and `CLOSE_AFTER_MS` 1.6 s: the eye follows it open and close.
   - The picked conversation slides in from the side the wheel turned to and fades up (`SWITCH_IN_DY`,
   `SWITCH_IN_MS`, `edgeArrival` in `ChatScreen.tsx`), never with reduced motion.
8. **Without the gesture.** VoiceOver and TalkBack read the strip as one adjustable control ("Seletor de agentes"):
   swiping up or down opens the next or previous agent.
9. **Who the person just talked to, then who they talk to most (addendum 2026-12-15, the owner's request).** The wheel
   opened on whoever the directory listed next, often an agent the person never wrote to. Now the open conversation's
   agent is in the middle; right beside it, one under and one over, the two the person wrote to last (`RECENT_NEAR`);
   then the others by how much the person writes to them, out to the least (`wheelAgents`). Both orders are the
   server's, so they are the same on every device: `GET …/me/most-talked-agents` (`mostTalkedAgents` in
   `packages/engine/src/dms.ts`), from the person's own messages of the last 30 days in the agent's DM or naming it
   anywhere, never an agent's answers or a routine's brief. It is asked again after the person sends a message. Before
   it answers, or on an older server, the latest conversations lead, then the right hand. Agents never written to stay
   on the wheel, the furthest away. An open wheel keeps the order it opened with, so nothing moves under the finger.

## Consequences

- A touch that starts in the 18-point strip at the right edge of an agent's DM no longer scrolls the conversation.
- The iPhone's Camera Control can't open it: that button only reaches an app with a camera session running.
