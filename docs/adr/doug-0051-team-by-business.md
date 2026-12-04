# doug-0051: The team by business

Status: accepted. This instance's own. 2026-11-20. Changes ADR 0137 §10 (the team templates) and
docs/adr/doug-0042-onboarding-curto.md (the team step); keeps docs/adr/doug-0030-time-doug.md (the Doug team).

## Context

The onboarding's team step showed the Doug team with all of its 17 agents checked, whatever the company does. A clinic
or a support desk does not need a traffic team of nine, and seeing it all at once scares the people this instance is
for. Meanwhile the gallery's six business templates still made small teams of generic agents (Iara, Caio, Ada…) with one
routine and at most one simple skill each, far below the Doug team, whose agents carry the house's skills.

The owner wants a company to install DougBot and find a team that already works for its business.

## Decision

- **A business is a choice of the Doug team's agents.** `packages/engine/src/doug-team/picks.ts` holds the business types
  (`BUSINESSES`: agency, store, clinic, software, support, services, and new: real estate, online courses, content
  creator) and the agents each starts with (`dougPicksFor`). The DOUG is always there; an agency has every agent; a
  store, online courses and the MARK come with the MARK's whole traffic team.
- **The team step starts from it.** The Doug team's view sends `picks`; the apps check the agents of the business picked
  on the company step and list the rest unchecked (`dougOffFor`, `packages/client/src/lib/team-plan.ts`). The person
  adds or removes anyone as before. "Outra coisa", no answer or an older server: every agent checked, as before.
- **The gallery's business templates make the Doug team.** `listTeamTemplates` shows each business as the Doug team's
  card with its agents, and `useTeamTemplate` makes it through `useDougTeam`. The Doug team is still made once per
  workspace (`doug_team.made`). The personal templates (ADR 0159) are unchanged.
- The generic business agents leave the code; agents already made from them stay as they are.
- Made on the first plan's hold, the Doug team now queues the two plan reminders, as any team card did.

## Consequences

- New business types are three new chips on the company step (web and phone), with their words in every language.
- Changing what a business starts with is one line in `picks.ts`; a test holds every pick to the material's handles.

## Addendum (2026-12-03): a server without the team's texts

A self-hosted server is not given the Doug team's texts (doug-0063 §5), so the business cards, the recommended one
included, answered "the Doug team isn't available here" to the first tap. Without the texts each business now makes a
small team of agents kept in code (`BUSINESS_TEAMS` in `team-templates.ts`: roles, channels, one routine each and up to
two skills, words in every language), and the card's line names those roles. With the texts nothing changes.
