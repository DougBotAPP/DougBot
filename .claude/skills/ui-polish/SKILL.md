---
name: ui-polish
description: DougBot UI rules and routine. Use before any UI, CSS, layout, spacing, alignment, component, screen, page, dialog, card, chat, menu, toolbar, form, email or on-screen copy change in DougBot (apps/web, packages/ui, apps/mobile, apps/desktop), and for any design review or polish pass. Every rule is a number. The routine fixes the kit component, sweeps every sibling, keeps the CI geometry check green, shoots before and after at 1280 and 390, and runs break-ui and Impeccable's audit.
---

# UI polish for DougBot

Measure, don't eyeball. Vision misses 1 to 2 px errors, source review can't see pixels, and a screenshot diff shows what changed, not what's wrong. Check the rendered screen.

## The kit's numbers (packages/ui tokens)

- Three control heights: 32 (toolbars, list filters, in-row actions, composer), 40 (forms, page and dialog buttons, search, selects, sidebar items), 48 (only the main action of a full screen). Radius is 30% of the height. Pills only for labels you don't press.
- Spacing steps 4, 8, 12, 16, 24, 32. Form fields 16 apart, a label 4 from its control. List rows 8 above and below (`--row-py`, 12 on touch): one line 36, with a 24 face 40, with a 32 control 48. Cards 16 inside (`--card-pad`). A plated button stays 8 from its row's or card's edges (`--action-clear`). A row of actions (`.ac-acts`) puts 16 between what the eye sees, on touch too, and two plated buttons 8 apart. A small button keeps its 32 plate on touch: its target grows to 44 past it (`--touch-target`), up and down only when it has words.
- Every page starts at `--page-top` (its title's line on the sidebar's workspace row, 20 on phones) and `--page-x` (24, 16 under 640). Header, toolbar and content 16 apart, list groups 24 (`.ac-groups`).
- No raw px for padding, gaps or heights. Use the tokens.
- Rounded inside rounded: inner radius is the outer radius minus the gap between them. For a box, derive it from what's inside: outer = inner + gap (the composer's 18 = 10 + 8). One exception to "pills only for labels you don't press": inside a fully round pill (the notice island), a face or button at its end is fully round and as far from the end as from the top, 4 when the pill leaves only 4 above it (`nest` in `scripts/geometry` checks it).
- Fonts are fixed: Source Sans 3 (the app, titles too), JetBrains Mono (code), Funnel Display (brand), Doto (dot type), Onest and Martian Mono (the kit's defaults, the desktop app). Never swap or "improve" them, whatever a tool suggests. A new font gets `--cap-mid` and `--cap-top` measured again.

## Rules

Layout
1. One spacing, padding and toolbar on every page: search on the left, tabs, filters and selects on the right. The page title starts at the same top and side on every page. From 761 the toolbar keeps one row, the search giving way down to 160. When even that can't fit it takes two rows (the search and the actions, then the filters in one sideways row). The search never goes under 160, on a phone either: when the actions don't fit beside it, it takes the top row alone and the actions lead the filters' row. Never a control alone on a row: a lone small filter shares a row, a lone segmented control fills its own.
2. Dense but comfortable, like Resend. When a screen feels crowded, regroup and space it. Don't just delete.
3. Content takes all the width it has. Fields in one form fill its width, each control as wide as its stack.
4. A leading square (face, icon tile, logo) never owns a column while the text beside it is squeezed: face, name and role on one line, text and controls full width below. A square beside 3 or more lines is a bug. This covers cards and the inbox. A DM has no face column at all, its header already says who it is.
5. Chat messages: the name's capitals start at the face's top (`.ac-faceline` with `.ac-captop`), and message text uses the full column width. A face beside a bubble starts on the bubble's top, never lowered to its first line of words (a DM's rows too). Geometry rule `bubbletop` holds it.
6. A dialog's inner card reads square-ish, never a wide flat strip.

6a. Words the selected tab shows are not repeated as a visible title under it or on the first card: the heading stays for a screen reader (`ac-visually-hidden`).
6b. A notice that stays on every page until someone acts (a newer server) is one line on a phone: short words, its button, the ×.
6c. An empty slot is a quiet plate, never a dashed cut-out. Dashed means "a file can land here".
6d. A conversation beside a docked pane is a rounded panel as the pane is, its header inside its top corners.

Alignment and spacing
7. Controls side by side share one height. Shrink the taller one.
8. Gaps between buttons are even and never zero: plated buttons 8 apart, icon buttons' plates 8 apart, header glyph boxes 32 and 8 apart. Header icon buttons get no plate on hover or press, only the icon colour changes.
9. Faces, tiles and controls stay at least 8 from every row edge and divider, also inside a highlighted or bordered row. Top padding equals bottom, left equals right, also when the button an end was left for isn't there (the end's padding follows `:has()` of it).
9a. A page's sheet loads with its page alone: a piece of a page drawn elsewhere imports its own sheet. `apps/web/test/page-sheets-css.test.ts` holds it.
10. Icons, ⓘ and count badges centre on the capitals' middle within 1 px (`.ac-iconline`, `0.5lh - var(--cap-mid)`), also inside a line of words. A face beside one line centres on it. Words right after an inline face share its baseline. Initials sit optically centred in their tile.
11. A picture taller than 1.25 lines beside 2 or more lines: the first line's capitals start at its top (`.ac-captop`). A step badge beside a name and a subtitle centres on the whole two-line block.
12. Menu rows are their kind's height, 2 apart, the menu's padding 4: a line 32, a name with its description 50, a row with a face 36 (40, 58 and 44 on touch). Every option in one select is the same height, a description line never makes one taller. A select never shows empty. A people select shows a small face.
13. List times end on one right edge. A list heading (GroupHeading) sits on its list's outer edge, 8 above it, 16 under the toolbar.
14. Text and placeholders sit vertically centred in their inputs. A native `<select>` drawn as a field takes
    `appearance: none` and the kit Select's chevron, 12 from its end: the system's arrow hugs a pill's round end.
    `apps/web/test/native-select-css.test.ts` holds it.
15. Borders and shadows survive rounded corners. Hover backgrounds stay inside their row. A scrolling parent never cuts a control's ring.
16. One class keeps one height, padding and gap on every screen.
16a. Every corner of a tile, card or button alike (no cut bottom-left corner, agentes.chat's shape). Only a pointer keeps one: a comment pin, a cursor's name tag, a chat bubble's tail. A "+" that adds someone is a glass circle, never a dashed tile. A panel with a glass `::before` is positioned itself: Safari and the Mac app stretch it over its parent otherwise. What an agent is doing over the composer is a glass pill on the composer's edge: "Ver" opens the run's task in a card over it (a sheet on a phone), only the name and the face open the profile. An agent's name in capitals reads through `shownName` everywhere.
16b. A column that scrolls never squeezes a block to fit itself: its blocks take `flex-shrink: 0`. One that clips itself (`overflow: hidden`, a glass lens) or has a `min-height` of its own would be pressed to a sliver once the list is long. Geometry rule `crushed` and `apps/web/test/qa-polish-css.test.ts` hold it.

Text
17. Wrap meaning, never cut it with an ellipsis. Give a fact value the room to stay on one line. No row wraps word by word. One exception, a product decision: Task manager rows (every section, on the web and the phone, and Agora's, the same list in one click) are one line, the title then its context in quiet type, cut with "…" at the end, the words whole in the kit's `Tip` on hover and keyboard focus (never a native `title`) and on the task's own screen on the phone. Words and their actions (a title and its buttons, a notice and its fix, a toast and Desfazer) are an action line (`.ac-actline`, phone `ACT_LINE`): the actions sit beside the words only while the words fit on one line there, else on a row of their own under the words, from their edge. A close × stays beside the title, outside the line. Ver detalhes and every toggle like it go under their words. Only one small control that keeps its place (a switch, a select, a chevron) ends a row with `.ac-actrow`.
18. No button covers text. Desfazer never takes its own column: it goes at the end of its sentence, or under it when there's no room.
19. Badge, pill and button text 4.5:1 (3:1 for large text) in both themes. An unread or waiting count at least 3:1 against what's behind it.
20. Less text: a title, at most one short sentence, the controls. Help goes behind an ⓘ beside its label, a title plus one sentence (Field's and SettingRow's `hint`). Under a field only a format example (`example`) or an error. Under a setting only what must stay in sight (`status`). Background reading goes to a site page, linked once. Cut sentences that only reassure.
21. No semicolons in product copy, in any language or surface. No em dashes, except member group headers like "DONO — 1". Long "·" chains read dense.
22. Links use the house link style, never the browser's blue underline. Third-party products and AI providers show their official logo, never a generic icon. Text between backticks is an inline code pill (`.ac-inlinecode`) wherever formatted words show: a message, a document, an agent's words on a card.

Components
23. On phones, a card's lone primary button is full width (at least 90% of the card).
24. Bulk actions (Aprovar tudo, Agora não para todos) are compact and aligned, never tall floating buttons.
24a. A button always shows its plate: an event pill's action ("Trocar" under "Respondi com…") is the secondary button's glass, never bare bold words. `apps/web/test/vidro-rules.test.ts` holds it.
25. Cards inside a message share one width and stand apart from the row's hover in both themes. A group of one shows the item itself, not "Used 1 tool".
26. A link that only shows one dialog opens it in place. It never navigates away.
27. Calendar events follow Google Calendar's look, with no curved accent border.
28. A long-running screen always has a way out (stop or back). A failure says what happened and offers a retry.
28a. A state that stops the agents (an account that signed out) carries its fix where it shows, in one click: "Reconectar" on the account's row opens the provider's sign-in from the click itself, never a fold, a menu and a step first. `apps/web/test/ai-accounts.test.tsx` holds it.
29. Motion is smooth. Nothing pops in, not a new card, not an opened thread.
29b. A list never removes a row above what the person reads while it glides. A conversation's mounted window only grows
    as rows arrive at its end (the reply, the agent's quick line, a notice) and gives the extra rows back at rest, 350 ms
    after the last scroll. A row taken from the top mid-glide made Chromium on a Mac jump the list back up and blank the
    new message. `apps/web/src/chat/timeline-window.ts`, held by `apps/web/test/timeline-window.test.ts`.
29a. A control that saves as it is let go of holds what was chosen until its last save is read back. It never goes back to the old value first. Saves go one at a time and the last one wins (`useHeldStep` in packages/ui, `useBrainChoice` on the phone). An option that belongs to a choice (a model's effort) opens right under that choice, never at the foot of the list, and picking the choice doesn't close the card. Held by `packages/ui/test/effort-slider.test.tsx` and `apps/web/test/*model-picker.test.tsx`.
30. Scrolling columns hide their thumb until hover.
31. Emails carry the DougBot look in light and dark clients.

Discord-style layout
32. Members column on the right, open by default on desktop, toggled from the header. Roles have configurable colours and their marks are full circles.
33. Agents hold no roles and answer the whole team (docs/adr/doug-0201-agents-answer-the-whole-team.md): no screen says
    whom an agent answers, asks for access to one or offers to narrow it. `apps/web/test/audience.test.tsx` and
    `packages/i18n/test/plain-computer-copy.test.ts` hold it.
34. Unread is a bold name and a left pill. A red count only for mentions.
35. The left sidebar has one "Mensagens diretas" section. The pinned bar under the header stays.

The glass (docs/adr/doug-0055-redesign-vidro.md; the owner's QA of 24 November 2026, each rule from a real defect)
36. Nothing covers a conversation on a wide window: a side pane opened beside it (a thread, search, an agent's page, its tasks) stands beside it as its own column from 1280 (`SidePanel` with `dock`), floating over a scrim only on narrower windows. One right column at a time: the DM's side and the members column step aside while a pane is docked.
37. Words on a solid block (today's date, a step's number, a filled badge) read `var(--on-ink, var(--bg))`, never `var(--bg)` nor `var(--raised)`: both are see-through inside the glass panels and the words vanish. Today and the current step are lime glass in both themes. `apps/web/test/vidro-rules.test.ts` holds it.
38. A segmented control is sized through `--seg-h` and `--seg-in`, never a bare `height` or `padding` on its track: its chosen pill stands as far from the rim on every side and the words sit in its middle. Geometry rule `segpill` and the vidro rules test hold it.
39. Every dropdown, select and right-click menu keeps rule 12 in the glass: 4 around the rows, 2 between, the corner the row's plus 4 (pill rows of 32 under a 20). A separator is a straight hairline between rows, never a border on a rounded row.
40. A presence dot stands a little past its face's corner, in a 2 px ring of the ground, never over the face or the Doug's logo. Two faces standing for a group show no dot.
41. A working line's ring is the size of the line's capitals (12, a 2 stroke), never a disc that outweighs the words.
42. Fields are glass inside glass panels. A token computed from tokens a panel overrides (`--field-bg` from `--sunken`) is computed once at the root: re-declare it in the panel's scope too.
43. One class names one thing. A button sharing its class with a dialog's body (`portal-send`) took the body's column and stacked its icon over its words.
44. Only the brand's colours on a chart or a meter: lines silver, lime for now and today. An agent's own colour stays on its face.
45. Simple screens show no ids and no field names in another language: a request's values are labelled in the reader's words (`approvals.fields`), ids only with Modo técnico.
46. A button floating over words ("Fim da resposta", the jump to the latest) is opaque, its hover too: built on `--vd-base`, never `--vd-pill`. `apps/web/test/vidro-rules.test.ts` holds it.
47. One agent, one face: a still bot (`BotFace`, small sizes, the Mac at rest) is the figure the living one (`BotVivo`) has, never the old SVG form. `packages/ui/test/bot-still.test.ts` holds it.

The phone's Conversas (the owner's pass of 4 December 2026, docs/adr/doug-0045-simple-mode.md addendum 2026-12-04)
48. A list of conversations is a chat app's: the face alone (no square or plate behind it, its presence badge on its corner), the words of every row from one edge, the time in the code face at the right. A group is a 42 face, the name at 17 over one line of preview at 15; an agent or a person is a 34 face and one line, the name at 16, then what was last said in the room it leaves. In each category the groups come first, a drawn hairline, then agents and people together, by last message, and no line between two rows. At a row's right only what the app knows: how much waits, the action that waits ("Publicar ↗"), a percent only where a plan counts its steps, "Em pausa" and why, "OK". One row look on every list of conversations (`ListRow` `convo`). `apps/mobile/test/features/home-light.test.ts` and `apps/mobile/test/android-chats-virtualization.test.ts` hold it.
49. No card pushes the conversations down: over the title only "Hoje", one closed line of what stopped and what counts (`TodayStrip`), whose chevron opens what stopped as a row and the person's own widgets small; it remembers being open. No black fill on the light stage: the kit's glass, the system's Liquid Glass only on fixed bars (a list redraws it as it scrolls).
50. A page's title never ends in "…" nor breaks inside a word at any text size: it grows at most twice, and a search beside it takes a row of its own when the title doesn't fit. A conversation's name wraps to a second line rather than ending in "…" (an agent's or a person's one line becomes two at a large text size); its preview is the one line that may.
51. What waits on the person is a round glass button at the top of every tab root, beside their face, with its count on its corner (the bell, `NoticesButton`), opening its page pushed with a way back. Never a fifth place in the tab bar, which keeps four so iOS 26's round search fits beside it, and never a tab hidden from the bar (it opens alone, with no way out). Where there is no round search, a large page's search is a field under its title, never one more round button at the top: four cut the workspace's name at 375. The site at a phone's width the same (`PhoneNotices`), its top bar's name giving way before its chevron (a step smaller, then "…"). `apps/mobile/test/features/home-light.test.ts` and `apps/web/test/mobile-tab-bar.test.tsx` hold it.
52. Usage in words people use: a share of a window ("semana 36%") or money, never "tokens"; an address by its start ("ana.ribeiro…"), never wrapped over three lines; what every row would repeat ("de Ana · Todos usam") said once over the list. A plan's bar on the phone is the lime while it has room (`usePlanTone`), never black on the light stage. A tool's app is where it happens ("Publicar no Instagram", `toolNames.on`), never a noun of it. `apps/mobile/test/features/usage-sheet.test.ts` and `packages/client/test/tool-review.test.ts` hold it.

The phone's browser (a self-hosted test of 4 December 2026)
54. A side panel's × covers nothing of the page under it: a head with controls of its own at the top right puts them on
    the ×'s line, 8 before it. Geometry rule `paneclose`.
55. A conversation on a phone always says who it is with and has a way back. A header may drop the name only beside a
    docked pane on a wide window. A long name wraps in its pill, never cut.
56. The phone's floating tab bar keeps its end places 8 inside the pill's round caps, so its last word is never pressed
    against the rim at 320 or 390. `apps/web/test/phone-browser-css.test.ts` holds 55 and 56.
57. "Esperando você" lists a thing once: a conversation an ask already stands for is that one row, with the unread count
    on it, and the head's count says the same (`askStandsFor`). `apps/web/test/lab-home.test.tsx` holds it.

Empty places
52. An empty place keeps the button that fills it, in simple mode and with every option alike, on the web and the phone:
    for who may, the button on the empty page (and the head's, where the full page has one), never only a line pointing
    elsewhere ("on the web"). For who may not, a line saying who can. A simple page that stands in for a full one
    (`labShape`) keeps its ways to create and its "Em breve". `apps/web/test/lab-portal.test.tsx` and
    `apps/mobile/test/features/portal-new.test.ts` hold it for Gestão.

What floats (a self-hosted test of 5 December 2026)
58. A box floating over words (a side panel, a drawer, a sheet, a column over the page, a band that holds a ×) stands on
    an opaque or frosted ground, at every width it floats. Inside a glass panel (and on a `.dm-side` anywhere) `--pane`,
    `--bg` and `--surface` are see-through: what floats restores them to `--vd-base` (vidro.css). Geometry rule
    `seethrough` and `apps/web/test/vidro-rules.test.ts` hold it.
59. Every screen of the phone app is declared in its stack (`apps/mobile/app/(app)/_layout.tsx`) with the system's bar
    and back (`pushed`), a sheet or a modal. The stack's default shows no bar: one left out opens with its title under
    the clock and no way back. A screen that draws its own bar is named with its way back in
    `apps/mobile/test/app-routes.test.ts`, which holds it.

60. A bubble whose name is left to screen readers keeps no empty line over its words, in a DM's column and in its
    threads alike. Geometry rule `hollowhead` and `apps/web/test/vidro-rules.test.ts` hold it.

Touch targets (a self-hosted test of 5 December 2026)
61. A control holds the box its own pseudo-element is drawn in. A touch target grown past a plate (`::after`,
    absolute, a negative inset) on a static control stretches over the box around it and takes every neighbour's tap.
    `all: unset` takes the `position` too: write `position: relative` beside it whenever the element has an absolute
    `::before` or `::after`. Geometry rule `loosehit` and `apps/web/test/unset-touch-target.test.ts` hold it.
62. Nothing sits behind the phone's floating tab bar unless it scrolls out from under it. A page the bar stays on
    leaves `--vd-tabbar-room` at its foot, a page laid out as a conversation (`shell__main--chat`) too when it isn't
    one (a live file's page). Geometry rule `undertabs` and `apps/web/test/phone-browser-css.test.ts` hold it.

Said once (a self-hosted test of 5 December 2026)
63. One sentence is on a screen once. A standing notice steps aside while the page says the same thing itself, whose
    line then carries the notice's fix, and a card opened into a row doesn't repeat the row on its own line.
    `apps/web/test/house-texts.test.tsx` and `apps/mobile/test/features/today.test.ts` hold it.
64. A sheet never stands empty: closing its last content, or that content being over, closes it.
    `apps/mobile/test/features/stopped-sheet.test.ts` holds it.

64a. A notice opens what it says: its message, or its own words whole where it has none, never the machinery that made
    it (a routine's instructions). The routine is a link there, by its name. `packages/client/test/routine-alerts.test.ts`,
    `apps/web/test/lab-home.test.tsx` and `apps/mobile/test/features/links.test.ts` hold it.

Type (the email pane, 7 December 2026)
65. Inter's tabular figures ("tnum") take the hyphen too, at a figure's width ("E - mail"): the body's text never asks
    for them, only a number that changes in place does (`tabular-nums` on its own class). Words beside a chip are the
    chip's size, and one line of words beside a 32 button sits on its middle. `apps/web/test/vidro-rules.test.ts`
    holds the first.

Native first on the iPhone (7 December 2026)
66. Where iOS has the control, the phone uses it: a field, a menu, a switch, a segmented control. A new one is a
    `*.ios.tsx` beside an Android file of the same name, never an import of `@expo/ui` from a shared file, and an
    action picked in a system menu runs after `MENU_GONE_MS`. `apps/mobile/test/features/native-ios.test.ts` holds it.

Light motion on the phone (7 December 2026)
67. The phone keeps still (`CALM`); what moves is light motion alone (`apps/mobile/src/ui/motion/light.ts`): an
    entrance is opacity and a rise of at most 12 points in at most 400 ms, a loop is a transform on the UI thread that
    runs only while `loopRuns` holds (stopped the moment the app isn't `active`), and each says
    `ReduceMotion.Never` and reads `useLightMotion` itself. Never a blur, a shader, a frame callback or a render per
    frame for it. What a tap opens or closes takes `useOpenMotion` (one fade in, one out, one spring for what makes
    room), never `reducedMotion ? undefined : …`, which `CALM` leaves dead. `apps/mobile/test/calm.test.ts` holds it.

A conversation's page (a WhatsApp number's, 8 December 2026)
68. A tool stands where it is used, never on a row of its own over the content: a list's filter is one button at its
    search's end (`SearchField`'s `end`, lit while a filter is on, each option's count as its hint), a composer's extra
    tools are lines of its "+" menu (`plusItems`) with at most one before send (`tool`), two buttons that speak of one
    thing are one button whose menu holds the other, and a choice made once stands among its settings. A column that
    shows one of several (a number) is titled by it, its menu holding the others. Such a title is a block of words,
    never a row (rule 4): its mark a glyph of the first line (`Icon inline`), its chevron in the end of its last
    word, so a name as long as the product takes wraps across the column's whole width, never cut.
    `packages/ui/test/toolbar.test.tsx`, `packages/ui/test/composer-format-bar.test.tsx`,
    `packages/ui/test/components.test.tsx`, `apps/web/test/whatsapp-cockpit.test.tsx` and
    `apps/web/test/whatsapp-media.test.tsx` hold it, and the cockpit's worst cases feed it to the geometry check.
69. A conversation's header is an action line: its controls stand beside the name only while the name fits on one line
    there, else on a row of their own under it, from its edge. A name alone is a MediaRow (its first line on the
    face's middle however many lines it takes), a name with a line under it a face line, and a phone's way back
    stands on the face's middle. `apps/web/test/whatsapp-media.test.tsx` holds it, and the cockpit's worst cases feed
    it to the geometry check.
70. In a run of one sender's bubbles who speaks is said once: a group's sender over the run's first bubble, who or
    what sent ours beside that bubble's time (on the phone, "Enviada por" over it). One rule tells senders apart on
    the web and the phone (`whatsappSender`): a group's member by number and name, as WhatsApp hides numbers, a
    conversation with one person all theirs. A run parts only where the screen says who (the phone's `runSender`),
    and the phone's sticker, with no bubble to write in, says it on a plate over it, as its time under it. Every
    bubble keeps its time, on its words' last line where a room as wide as the time fits after them (`placeTimes`),
    else under them. `apps/web/test/whatsapp-cockpit.test.tsx`, `apps/web/test/whatsapp-bubble-times.test.ts`,
    `packages/client/test/whatsapp-runs.test.ts` and `apps/mobile/test/features/whatsapp-chat.test.ts` hold it.

The conversations sidebar (the owner's pass of 8 December 2026, docs/adr/doug-0045-simple-mode.md addendum 2026-12-08)
71. The sidebar has one edge on each side: the workspace's mark, the first tab's word and every face start on one
    line, and the header's last glyph, the tabs' last glyph and the rows' times end on another. Geometry rule
    `sideedge`. Its glyphs ("+", the toggle, the search) are 20 in their 32 boxes, the search in ink at rest, and the one
    plate at rest is what is open (a tab, a row), flat with no rim: a category's title stands on none. `apps/web/test/lab-glass-css.test.ts` holds it.
71a. In a category the groups stand on top, a hairline, then the agents and the people together by their last message.
    A group is a 32 face and two lines in 50, an agent or a person a 26 face and one line in 40, their words on one
    edge. A category's line is never mixed by kind again. `apps/web/test/lab-sectors.test.tsx` and
    `apps/web/test/lab-glass-css.test.ts` hold it.
72. A face that stands for a conversation with no name beside it says the name on hover and on keyboard focus and
    carries its unread count on its corner. It says it once: what the rail's own label names (`data-rail-label`, a
    face or a rail button) carries `data-no-tip`, or the kit's tip says the name again over it. Where it is the
    conversation's only place on the screen (the pinned strip), it keeps the row's menu too: a right click, the menu
    key and a held finger. `apps/web/test/lab-side.test.tsx` holds it.
73. A count the sidebar restyles is written under the sidebar's own class: the glass paints every sidebar count with
    three classes' weight, and a lighter rule loses in what ships. `apps/web/test/lab-glass-css.test.ts` holds it.
74. A generated picture or video shows in its frame, `GenCard` (web and phone): model, facts, credits and "Usar na Mídia"
    under it, one card for a message's generations. It keeps its own width in a message, never stretched over the row,
    and is never taller than half the window; its Doug and words shrink with it (`genSceneScale`). A call a person
    approved keeps it too: what it made goes on the reply (`engine-brains.test.ts`), never only as a chip of its proof.
    `apps/web/test/media-studio.test.tsx`, `apps/web/test/gen-card-size-css.test.ts` and
    `apps/mobile/test/features/gen-card.test.ts` hold it. Its video keeps the speed button however narrow the
    bar (the total time, the sound and the clock leave first): `packages/ui/test/video.test.tsx`.
75. A pseudo-element is named outside `:is()`, `:where()`, `:not()` and `:has()`. Inside one it is no error and no
    match: the rule misses what it was written for without a word (a reduced-motion list that left the composer's glow
    running, the plate under a held face). Write each selector out. `apps/web/test/pinned-drag-css.test.ts` sweeps
    every stylesheet.
76. A thing moved by hand is the thing itself: the real element follows the pointer, never a copy, what makes room
    glides, a quiet plate shows where it would land and a label says what letting go there does. Let go, it glides to
    its place and nothing jumps in the frame the page takes over: a glide after the page changed is transform and
    opacity, never layout. A click stays a click (5 px of slop), Esc or a lost window puts everything back and the
    release after it is no click, reduced motion lands at once. Every move is in the thing's menu too, for a finger and
    for the keys, and a menu the keys opened gives them back to what it was opened on when it closes (`MenuAt`'s
    `opener`), so the next move is the same keys again. `apps/web/test/side-drag.test.ts`, `lab-side.test.tsx` and
    `packages/ui/test/menu-at.test.tsx` hold it; a row moved to another part of the list, or a part among the others, `part-drag.test.ts` and
    `lab-sectors.test.tsx`.
77. A hairline or a gap that only ends a group (the pinned over the list) is drawn, never said: a plain box, or a
    hidden item where it stands in a list, never an `<hr>`, which a screen reader calls a separator (and the lint
    refuses to hide). The one separator heard in a sidebar is the edge that resizes it. A menu's separator and a line
    a person wrote in a message keep their role. `apps/web/test/sidebar-resize.test.tsx`, `lab-side.test.tsx` and
    `sidebar-agents.test.tsx` hold it.
78. A message with nothing to say draws no bubble and, when nothing else of it shows, no row: a bubble holds words
    (or a decision's head), never only its name and time. A background work's own anchor ("Isso vai levar um
    tempo…", its words hidden) leaves the conversation once its line goes (`silentWorkAnchor`, web and phone).
    Geometry rule `hollowbubble` and `packages/client/test/reply-details.test.ts` hold it.
79. A picture drawn for one size and shared (a bot's still portrait) is laid in shares of its box, and a face takes
    the one of its own measured size: one of 36 left ready by another face stood whole in a box of 24 and covered the
    gap to the bubble. `packages/ui/test/bot-material.test.tsx` holds it.
80. The session's use stands beside the message box, outside its round end, centred on the box's last row, never on a
    row of its own under it: the box gives up that width. It is the icon alone in every case, the context's share
    only in its card. The card says what the session cost, and each model's own
    amount when one of them has no known price. `apps/web/test/composer-usage.test.tsx` holds it.
    The rail's usage of the connected AIs is one icon too, however many there are, a dot only when one runs low:
    each account's limits are in its hover card. `apps/web/test/lab-shape.test.tsx` holds it.

What the list announced (16 December 2026)
81. What a conversation's row or a notification announces is what the conversation shows on opening: the words of the
    preview stand in the message itself, never only inside a card's fold (`reportWords`).
    `packages/client/test/routine-report.test.ts` and `apps/web/test/routine-report-card.test.tsx` hold it.
82. How a conversation opens is decided by what its address says, never by a list that may land later: a DM is a DM
    before the directory answers (`ChannelChrome.dm`). Opened as a group for an instant, it stayed away from its end.
    Where it lands on an unread message is looked at again while late pieces grow: a card loaded under its words never
    pushes them off the top (`landAtLine`). `apps/web/test/dm-open.test.tsx` holds both.

Feathered edges (17 December 2026)
83. A strip that blurs or fades a scroller's edge lies on that scroller's own edge. When the scroller runs out past its
    box (a negative margin to the work area's edge), the strip runs out by the same variable (`--board-bleed`), and it
    fades into a solid ground, never the see-through `--pane`. `apps/web/test/portal-tabs-css.test.ts` holds it.

The same work, the same drawing (17 December 2026)
84. Work a person approved in the chat (a script, a carousel, a copy) is drawn by the same pieces wherever it goes: the
    card in Gestão and its task read the description through `readCardSheet` and draw it with the block's own `Part`,
    never as a run of text with our marks in it. A support translation stands under its text, a step quieter. A sheet
    is edited by its button alone. A scene's words and its words on screen start on one line, and its heading's
    controls wrap. `packages/ui/test/card-sheet.test.ts`, `apps/web/test/card-sheet.test.tsx`,
    `apps/web/test/card-sheet-css.test.ts` and `apps/mobile/test/features/card-sheet.test.ts` hold it.

A gradient is no colour (18 December 2026)
85. A token that holds a gradient in any theme (`--lab-lens-hover-bg`, `--vd-pill` in the light glass, `--vd-green`)
    goes only where an image goes: a layer of `background` or `background-image`. Inside another gradient, in
    `background-color` or in `color-mix()` the declaration is invalid there and draws nothing, without a word (the
    held row of the list drew see-through, a stage well and a sent bubble lost their ground). Where a colour is
    needed, a colour token stands beside it (`--vd-pill-tint`, `--vd-green-tint`). `apps/web/test/gradient-token-css.test.ts`
    sweeps every stylesheet.

While the agent works (19 December 2026)
86. An agent at work takes nothing from the message box: typing, sending and recording an audio stay, the microphone
    beside the stop button, on the web and the phone. Only typed text hides the microphone, as Send takes its place.
    `apps/web/test/vidro-rules.test.ts` and `packages/ui/test/composer-voice.test.tsx` hold it.

Room, not the window (19 December 2026)
87. What stacks or gives way does so by the room it has (a container query, a track with a least), never by the
    window alone: the same profile, table or toolbar stands in a page, a docked pane and a sheet. A `<Trans>` takes
    `t={t}`, or it keeps showing its key when the language lands after it, and a routine's next run is said on the
    routine's own clock (`routineZone`). `apps/web/test/ui-sweep-css.test.ts` and
    `packages/client/test/routine-zone.test.ts` hold it.

The window's own buttons (19 December 2026)
88. In the Mac and Windows apps nothing of ours stands on the window's buttons, at any width: the Mac's room at the
    bar's left end stays at 720 too, what floats from the window's top (a side pane, a scrim, a call's stage) starts at
    `--titlebar-h`, and a page outside a workspace adds `--desktop-strip-h` over its head.
    `apps/web/test/ui-sweep-css.test.ts` holds it. Look at it with `data-desktop="mac"` and `"windows"` at 1024 and 720.

An answer in words (20 December 2026)
89. Where an agent's card takes an answer in the person's own words, the field is `AnswerField` (phone `AnswerForm`):
    ⌘/Ctrl+Enter sends and the keys show, the microphone stands at the row's end, and sending while it records sends
    what was said. Never a bare textarea with buttons of its own. `apps/web/test/answer-field.test.tsx` holds it.

An email is an email (20 December 2026)
90. A request to send an email shows as the email, whichever app sends it (a mailbox, Resend, Gmail through Composio):
    subject, sender (a face, the name over the address), to, then its files as tiles with type and size over its words, and a line when the words speak of an
    attachment and none goes (`EmailFiles`, web and phone, the chat's card too). A file's glyph is of its name's first
    line. A request's dialog uses the window's sides: what it will do in the wide column, with all about the request (why,
    where, until when) in a narrow one beside it, parted by its own room, its top clear of the notice island. How it got there is one quiet line that opens on a click, never a card of its own. A time ahead is said by `upcomingAt`, never `whenAt` ("agora").
    `apps/web/test/approval-email.test.tsx`, `packages/engine/test/connector-email.test.ts` and
    `packages/client/test/approval-email.test.ts` hold it.

A long list has a search (21 December 2026)
91. A select of ten options or more opens with a search field, focused, that ignores accents and capitals. The kit's
    `Select` does it alone (`SEARCH_FROM`): never a long list to scroll, nor a search of a screen's own beside one.
    `packages/ui/test/select.test.tsx` holds it.

Plates and names (21 December 2026)
92. A rule that repaints every glass leaves the ink tips out (`.ac-hint__bubble`): their words are the ground's colour,
    and vanish on any plate but their own. `apps/web/test/vidro-rules.test.ts` holds it.
93. A name of one word is never broken inside ("Cloudflar / e"). Beside a button it keeps its width and the button
    takes the line under it, and columns come only where the longest name and its button fit one line.
    `apps/web/test/dev-page-css.test.ts` holds it.
94. A choice of AI offers every one the workspace has, in the one picker (`LabPickerBody`): its accounts, keys, models
    and effort, and "+" to connect another. Never a short list of a screen's own. `apps/web/test/dev-page.test.tsx`
    holds it.

A state that comes and goes (24 December 2026)
95. What the app says of itself for a moment (the phone's "Reconectando") covers nothing: the page goes down by its room
    and comes back with it, on the page's own edges, and a page that can't go down shows none. It is said only once it
    lasts (`RECONNECT_GRACE_MS`): the socket closes with the app in the background, and every return to it read as a
    failure. A row that scrolls sideways inside a card runs to the card's edges, never cut by a line inside it.
    `apps/mobile/test/features/header-status.test.ts` and `today.test.ts` hold it.

Big screens (24 December 2026, docs/adr/doug-0237-big-screens.md)
96. A phone app's screen is laid out by the room it has (`usePane`), never by the window's width: on an iPad it stands
    beside a rail and a list, on an iPhone Duo open it is one page of two and nothing pressable crosses the fold. A page
    that needs both pages or its whole width is named in `wide/rooms.ts`, any other gets a column of reading. A
    conversation, a page of words and a sheet never stretch over a big screen, and cards go in columns (`PaneGrid`).
    `apps/mobile/test/big-screens.test.ts` and `apps/mobile/test/features/pane-layout.test.ts` hold it.

No machine words
53. No raw markup or server English reaches a person. An agent's line in an answer line's shape that draws nothing
    (`::block[…]`) never shows (`withoutStrayDirectives`), and a schedule is said by the apps in the reader's words
    (`ruleSentence`, `cronSentence`), never the server's `trigger.description`, which is for the models.
    `packages/ui/test/stray-lines.test.ts` and `apps/web/test/routine-cron-words.test.tsx` hold it. Nor the server's
    own address: a line the server writes for a person links by name to a path of the app (`namedMessageLink`), since a
    self-host's `PUBLIC_URL` may be a loopback. `packages/engine/test/team-incidents.test.ts` holds Doug's notice.

## Routine for every UI change

1. A big batch (many screens or reports): show proposals first, with the before, the after and the reporter's exact words per item. Build after the go-ahead.
2. Fix the kit component in packages/ui, where every caller routes through, not the one screen.
3. Sweep: grep every place the pattern appears in apps/web, packages/ui, apps/mobile and apps/desktop, including places nobody reported, and fix them in the same change. The phone gets the same fix.
4. Run break-ui on worst-case data at real widths (below).
5. Run Impeccable's audit and triage the hook's findings (below).
6. Keep the geometry check green. CI's Geometry step lays out every screen the tests reach at 1280 and 320 (`scripts/geometry`). Locally run only `bun test scripts/geometry/check.test.ts`. A rule here with no check yet gets one in `scripts/geometry/rules.js`, with a bad and a good fixture. Update `baseline.json` only after fixing offenders or for a verified false positive.
7. Measure what ships. The build can order CSS differently from dev (a `translate` beside a `transform` was dropped once). Check the build's CSS too.
8. Shots before and after at 1280 and 390, light and dark when colour changed, with toggled states open (menus, Advanced sections, expanded rows, hover). After shipping, publish one before and after page. Each release also gets a visual sweep for problems nobody reported.
9. Done means every clause of the ask is checked on a real screen.

## break-ui

Run the break-ui skill on any component or screen that renders data: names, emails, counts, titles, translations, empty and huge lists. Look at the component's real container width, at 320 and at the widest, and in dark mode. Feed the worst case through the component's test fixture, so CI's geometry check keeps measuring it. Its dev-only toggle never ships.

## Impeccable

- Its hook runs by itself after every Edit or Write of a UI file, and again at Stop. Fix real findings. For a false positive, say why in your reply. Add an ignore only with `--local` (git-excluded), never in the shared `.impeccable/config.json` of this public repo without approval.
- Before calling a screen done, run `/impeccable audit <target>`. It only reports.
- For a fast deterministic pass over many files, run the launcher in the impeccable skill's folder: `scripts/impeccable detect <paths>`.
- In this repo, don't run the commands that write project files or change the product's look: `init`, `document`, `extract`, `critique` (it saves reports into the repo), `live`, `generate`, `craft`, `shape`, `bolder`, `overdrive`, `colorize`, `delight`, `pin`, `hooks on` or `hooks off`. Its live mode stays off (`IMPECCABLE_LIVE_COPY_AGENT=off`). Never take its font advice.
- Keep frontend-design and design-taste-frontend off app screens.
