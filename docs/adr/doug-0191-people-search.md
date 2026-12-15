# doug-0191: People and companies, for every agent with nothing to set up

Accepted 2026-12-15.

## 1. Context

"Find dentists in this city with an email", "who owns this company", "how do I reach it" are among the first things
people ask an agent. Agents answered with a dozen web searches, slowly, and often with an address nobody published.
Services that sell this need an account, a key and a price per lookup, which a self-hosted server doesn't have on its
first day.

Brazil's company register is public and complete: every company, its activity, city and owners. What is missing is a
way to ask it "which companies of this kind are open in this city", and to join it with what each publishes.

## 2. Decision

One built-in tool, `people_search` (`packages/engine/src/people/`), with no scope, key, account or setting, so every
agent has it: the ones that exist, the ones to come, on the Cloud and on any server. It answers three questions:

- `activity` and `city`: the companies, with who runs each and how to reach it;
- `company` (a name, a CNPJ or a site): that company, whole;
- `person` or `role`: the open web, through the agent's own `web_search`.

One call does the whole work in parallel, inside a fixed time, and what doesn't answer in time is left out. Every
fact says where it was read. The person sees the result and its sources, never a service to connect.

## 3. Which companies: our own index

`packages/engine/scripts/company-index.ts` makes the index from OpenCNPJ's published copy of the register, which
its authors offer free of charge, commercial use included. One download, read as it comes; a pause the host asks for
is waited out. Each part is checked against the size and CRC the file gives, a file that changes halfway stops the
build, and a release is written whole or not at all.

The index holds companies only: number, name, month opened, size, district and the company's own email domain. No
partner, email or phone number is in it. Someone who is their own business is there only under a trade name that isn't
their name, and a tax number written after a name is taken out. A company whose legal name has a person's name in it
keeps it: that is the company's name.

It is static files: for each state, a list of contents and a file of blocks of 500 rows, each gzipped by itself
(`index-format.ts`). A search reads the state's contents once and then one block by HTTP range, so there is no
database, no server and no import on the installation. The reader trusts the host with little: sizes are capped, a
range must be the one asked for, and contents that don't add up read as no index. `COMPANY_INDEX_URL` names the address; empty turns it off.

With no index, the register's public search (minhareceita.org) answers the first page. It is shared by everyone who
uses it and often refuses, so it is asked once for a place, kept for a day and left alone for two minutes after a
refusal, and the agent is told to say the list may be partial.

Activities are matched in code from the words people use ("dentista", "academia") to the official list
(`activities.ts`); cities from IBGE's (`places-br.ts`). A word or a city that matches nothing is said, never guessed.

## 4. Who runs it: the register, live

Only for the few companies shown, by number, from copies of the register that answer one at a time (`register.ts`:
OpenCNPJ, then minhareceita.org, then BrasilAPI). One that fails, or answers with another company's record, rests for
a minute; a server asks each for eight at a time at most, and the same number once however many agents want it.

Answers are kept in memory for a day; there is no table of people or companies. What a conversation keeps is what any
tool leaves in it: the run's transcript, until it goes with the conversation, and the reply the person asked for. The
run's steps and the cards under the reply name the companies and leave out owners and contacts. A search for a person
is a web search, and its sources are kept as a web search's are.

What is personal and isn't the company's stays out in code: CPFs, masked ones too, and age bands are never read; a
sole trader's address, phone and mailbox, which are a home's, are dropped; an accountant's mailbox is dropped.

## 5. How to reach it: its own site

A site is shown only when proven to be the company's (`site.ts`): its CNPJ, its registered phone or address is on the
page, or it is the domain of its registered mailbox. An address the agent gives is opened only under the rules every
address it gives is (ADR 0117), so nothing read in the workspace leaves inside one. Contacts are the ones the site publishes. No address is guessed
from a person's name, no mail server is probed, an address the site hides from robots stays hidden, and the boxes for
privacy requests and automatic mail are left out. Pages are read through the server's own guard for outside
addresses, and hidden instructions in them are reported as on any page (ADR 0117).

## 6. Sources refused

- The `.br` domain register (RDAP): its terms forbid use for advertising or similar purposes.
- Google News' feed: personal, non-commercial use only.
- Professional networks' own pages: their terms forbid robots. A web search may name a profile; nobody opens it.
- Paid people databases: an account and a key, and people who never published what they sell.

## 7. Phases and what closes each

1. **Engine.** The tool, with every source replaceable in tests. Closed by `people-search.test.ts`: the rules of §4
   and §5, each failure said, the prompt still under its ceiling (`turns-eval.test.ts`).
2. **Index.** The whole register, all states. Closed by `packages/engine/eval/people.ts`, which prints numbers only:
   how many searches found their activity, how long they took and how many companies came with an owner, a contact
   and a site. In December 2026: 12.2 million companies in 262 MB; 16 searches of 16 answered, half of them in 3.5
   seconds or less and the slowest in 5.5, all the companies with an owner, 95% with an email and 55% with a proven
   site. Through the register's own search the same asks gave 47% and 13%.
3. **Publishing.** The files at `COMPANY_INDEX_URL`, remade each month. Nothing is deployed for it: an installation
   uses the index from its next search. `latest.json` goes up last, so a release is never seen half there.
4. **Later, if the numbers ask for it.** Companies outside Brazil, and roles found beyond the web search.

## 8. Limits

- Lists by activity are Brazil only. Elsewhere the agent has the company's site and the web.
- The register knows owners and directors, not employees: a role such as "head of marketing" depends on what the web
  search finds.
- A page of a list may come short: a company that closed or moved since the index leaves its place empty, so that no
  page repeats or skips another's.
- Many small companies publish no contact at all. The answer says so.
