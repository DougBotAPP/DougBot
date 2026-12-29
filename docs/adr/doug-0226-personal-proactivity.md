# 0226. Personal proactivity across agents

Status accepted, 2026-12-23.

A person who has several agents running rondas should get one useful conversation about a pending decision. A report, its approval card and its follow-up must agree on who can see it and whether it is still open.

## Decision

Keep the existing scheduled rondas, their model budget and the person's DM. The personal settings live alongside the member's timezone and week preferences. They narrow the sources and subjects available to the detectors. They never enable a disabled agent or grant access to an account. A manual run remains an explicit request.

A detector describes a fact using a stable key, its topic, a bounded description and, where available, a reference for rechecking it. The ranking favors urgent facts, the assigned agent, then a matching specialty. If two running agents independently select the same nonurgent fact first, the less specialized one yields. The membership lock serializes changes to delivery preferences and the daily count. A unique key per workspace, person and fact protects against duplicate delivery even during retries. The message and any approval buttons commit with the claim. Private wake notes stay private. A prepared reply still goes through the existing approval path.

The default allowance is three spontaneous messages a day, between 08:00 and 19:00 local time. Ideas go to the digest. Urgency can bypass the quiet period only by explicit opt-in. Scheduled opening briefings, manual requests and reminders explicitly set by the person are separate from that allowance. Deferred items remain available in the personal follow-ups. Doug can consolidate eligible items at the next opening. Delivery depends on the enabled schedules and synchronization of connected services.

A linked dependency keeps its private verification instructions in the routine. Pausing or snoozing preserves its retry count. Resolving the last check closes the corresponding initiative. Personal controls and Doug Central use the same visibility checks. A reminder rechecks access and points to the original conversation.

Learning uses recent outcomes for this person, workspace, agent, topic and local hour. Three negative signals can defer an ordinary suggestion. Ignored means open with no interaction for 48 hours. Reset advances the learning cutoff and preserves the 30-day usage totals. Costs are the recorded costs of runs associated with initiatives. Cost per accepted suggestion divides that total by accepted suggestions.

Amended 2026-12-29: silence defers only a bare notice, a line sent with no agent run behind it. Work an agent prepared is held by what the person did (three dismissals or snoozes) or chose (a topic set to digest), never by the absence of a click: a message read and answered in the chat records no interaction, so everything on that topic, finished work included, stopped arriving. The daily limit and quiet hours still apply to it.
