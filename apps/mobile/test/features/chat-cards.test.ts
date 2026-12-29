import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@dougbot/client";
import { savedToolBlock } from "@dougbot/client/lib/reply-details";
import { hidesBody } from "../../src/features/chat/logic";

/** A file of the app, as text: where a reply's parts go lives in components the tests can't render. */
const source = (path: string) => readFileSync(join(import.meta.dir, "../../src/features/chat", path), "utf8");
/** Where each piece first shows in a file, in the order given. */
const at = (text: string, pieces: string[]) =>
  pieces.map((p) => {
    const i = text.indexOf(p);
    if (i < 0) throw new Error(`not found: ${p}`);
    return i;
  });
const ascending = (xs: number[]) => xs.every((x, i) => i === 0 || (xs[i - 1] ?? 0) < x);

describe("a reply's tools sit last", () => {
  test("saved: its words, what it changed and its cards, then its tools", () => {
    const row = source("MessageRow.tsx");
    expect(
      ascending(
        at(row, [
          "{openerPart}\n                    {relayQuote}\n                    {words}\n                  </>\n                )}",
          "<Receipts message={m} onTap={onTap} onLongPress={press} />",
          "{cards}\n            {phoneCall ? <PhoneCallCard call={phoneCall} /> : null}\n            {/* Its tools after",
          "<TurnTools",
          "<SavedTools",
          "<NoAiCard message={m} />",
          // The foot is the reply's last part: only the 👍 a double tap pops over the row follows it.
          "{foot}\n          </RowPartContext.Provider>\n        </View>\n        {popNode}\n      </Pressable>\n    </>\n  );\n}\n",
        ]),
      ),
    ).toBe(true);
    // The cards above the tools are an issue's and a mission's; the thread, the reactions and the send state go under.
    const [cardsAt, footAt, endAt] = at(row, ["const cards = (", "const foot = (", "\n  if (onRight) {"]);
    const cards = row.slice(cardsAt, footAt);
    const foot = row.slice(footAt, endAt);
    for (const card of ["<IssueWorkCard", "<MissionCard", "<PlanCard", "<ReviewCard", "<SetupFailedCard"])
      expect([card, cards.includes(card)]).toEqual([card, true]);
    for (const part of ["<ThreadLink", "<Reactions", "<Sending"])
      expect([part, foot.includes(part)]).toEqual([part, true]);
  });

  test("what waits for a person's click comes after the tools, the thread and reactions under it", () => {
    const row = source("MessageRow.tsx");
    const [toolsAt, footAt] = at(row, [
      "<SavedTools\n",
      "{foot}\n          </RowPartContext.Provider>\n        </View>\n        {popNode}\n      </Pressable>\n    </>\n  );\n}\n",
    ]);
    const last = row.slice(toolsAt, footAt);
    for (const card of [
      "<NoAiCard",
      "<StretchCard",
      "<ProposalCard",
      "<InstructionProposals",
      "<ApprovalInline",
      "<HandoffCard",
      "<QuestionCard",
      "<SecretCard",
      "{missionAsks}",
    ])
      expect([card, last.includes(card)]).toEqual([card, true]);
  });

  test("a mission's asks: each is drawn, for a person's message too, and its card stands for its words", () => {
    const row = source("MessageRow.tsx");
    for (const card of ["<DecisionCard", "<CommandCard", "<DeliveryCard", "<SuggestionCard"])
      expect([card, row.includes(card)]).toEqual([card, true]);
    expect(row.split("{missionAsks}")).toHaveLength(3);
    const words = (meta: Message["meta"]) => hidesBody({ body: "x", meta } as Message);
    expect(words({ missionCommand: { id: "c1", missionId: "m1", command: "ls" } })).toBe(true);
    expect(words({ missionDelivery: { id: "d1", missionId: "m1" } })).toBe(true);
    expect(words({ missionSuggestion: { status: "pending", missionId: "m1" } })).toBe(false);
  });

  test("live: none drawn, nor any of its words: the reply brings them whole", () => {
    const live = source("LiveRows.tsx");
    for (const part of ["<TurnTools", "<RevealText", "run.text"])
      expect([part, live.includes(part)]).toEqual([part, false]);
  });

  test("live: its steps open only from the working line's words, in a sheet of their own, already open", () => {
    const live = source("LiveRows.tsx");
    expect(live).toContain("<StepsSheet");
    expect(live).toContain("const tap = openBrowser ?? openSteps;");
    const sheet = source("StepsSheet.tsx");
    expect(sheet).toContain("<Sheet open={open && Boolean(run)}");
    // Simple screens get the steps in words on a timeline (doug-0046); technical ones keep the block, already open.
    expect(sheet).toContain("<Timeline steps={steps} />");
    expect(sheet).toMatch(/<TurnTools\s+open\s/);
    expect(sheet.slice(0, sheet.indexOf("function CurrentSteps"))).not.toContain("turnItems(");
  });
});

describe("agents it talked to: one pill under the reply it belongs to", () => {
  test("saved: the pill sits in the reply's body, right under its words, media and voice; the row keeps its grouping", () => {
    const row = source("MessageRow.tsx");
    expect(row).toContain("const grouped = groupedIn;");
    expect(row).not.toContain("{pair}\n      {quote && !inBubble");
    expect(
      ascending(
        at(row, [
          "<View style={[styles.body, { gap: rhythm.part }]}>",
          "{voiceOf(meta) ? <VoiceMessage message={m} /> : null}",
          "{pair}",
          "{foot}\n          </RowPartContext.Provider>",
        ]),
      ),
    ).toBe(true);
    const pill = source("ConsultGroup.tsx");
    expect(pill).toContain("borderRadius: 16,");
    expect(pill).toContain("borderWidth: StyleSheet.hairlineWidth,");
    expect(pill).not.toContain("boxShadow");
    expect(pill).toContain("accessibilityLabel={label}");
    // Its time never shrinks; the names and how it went give way, inside the rim.
    expect(pill).toContain('time: { fontVariant: ["tabular-nums"], flexShrink: 0 },');
    expect(pill).toContain('from: { fontWeight: "600", flexShrink: 1, minWidth: 0 },');
    expect(pill).toContain('name: { fontWeight: "600", flexShrink: 0.0001, minWidth: 0 },');
    expect(pill).toContain('overflow: "hidden",');
  });

  test("live: the working line carries the pair, the one asking and the one asked, while the turn works", () => {
    const live = source("LiveRows.tsx");
    expect(live).not.toContain("useRunConsults");
    expect(
      ascending(
        at(live, [
          "if (asking && e.consult === asking)",
          '<AgentFace agentId={e.id} size={18} mode="idle" />',
          '<AgentFace agentId={asking.to} size={18} mode={asking.yours || asking.wait ? "idle" : "think"} />',
        ]),
      ),
    ).toBe(true);
  });

  test("the row says no answer: only faces, names, a short word, the time and what was asked", () => {
    const group = source("ConsultGroup.tsx");
    const pair = group.slice(
      group.indexOf("export function ConsultPairRow("),
      group.indexOf("export function MobileConsultTree("),
    );
    // The answer's words wait in the tree a tap unfolds (`MobileConsultTree`), never on the row.
    expect(pair).not.toContain("previewOf");
    expect(pair).not.toContain(".answer");
    expect(pair).toContain('<Icon name="swap"');
  });

  test("a notice whose reply isn't here is the same row, not a card with the answer", () => {
    const line = source("EventLine.tsx");
    expect(line).toContain("items={[pairItemOf(consulted.consultation)]}");
    expect(source("cards.tsx")).not.toContain("Consultation");
  });

  test("an answer far below its question is the same row, never a line of words or a pill", () => {
    const line = source("EventLine.tsx");
    expect(line).toContain("items={[fold.consultation]}");
    expect(line).not.toContain("consultFarKey");
    expect(source("ConsultGroup.tsx")).not.toContain("TalkPill");
  });

  test("a hand-off by direct message is the same row on its reach line, left out of the reply's own row", () => {
    const reach = source("ReachLines.tsx");
    expect(reach).toContain('<ConsultPairRow askerId={authorId} channelId={channelId} items={[talk]} place="list" />');
    expect(reach).not.toContain("reach.see");
    // One older than the conversation's list goes back is loaded on its own, never the "Entregue ao" text.
    expect(reach).toContain("useReachConsultation(orgId, message, reachOpens(e) ? e.consultationId : undefined)");
    const row = source("MessageRow.tsx");
    expect(row).toContain("const reached = useMemo(() => reachHandoffs(m.meta), [m.meta]);");
    expect(row).toContain("    consulted,\n    reached,\n  );");
  });
});

describe("an exchange between the same two agents", () => {
  test("is one row on its first asking run's reply, and one conversation when opened", () => {
    expect(source("ConsultGroup.tsx")).toContain("consultationIndex(list.data)");
    expect(source("ConsultGroup.tsx")).toContain("consultPair(items, now, askerId,");
    expect(source("ChatScreen.tsx")).toContain("consultationIndex(consultData).exchanges");
    expect(source("ConsultationScreen.tsx")).toContain("useExchangeConversation(");
  });
});

describe("one call is its own line", () => {
  test("live, kept and saved replies and a single question to a teammate draw the line, not the block", () => {
    const tools = source("ToolCalls.tsx");
    expect(tools).toContain("const one = calls === 1;");
    expect(tools).toContain("one={one}");
    expect(tools).toContain("if (lone) {");
    const work = { steps: 1, calls: [{ name: "create_issue" }] };
    expect(savedToolBlock({ work }, undefined, [], "mobile")?.lone?.tool).toBe("create_issue");
    expect(tools).toContain("<Line line={{ ...only.line, detail }} color={color} onToggle={onToggle} keep={keep} />");
  });
});

describe("nothing more than the message shows", () => {
  test("a lone quick read draws no block; no block opens on nothing or says it used no tools", () => {
    const tools = source("ToolCalls.tsx");
    expect(tools).toContain(
      "const now = quietWork(items) || (done && !inDetails && !showsActivity(org)) ? null : toolNow(items);",
    );
    for (const work of [undefined, { steps: 0 }, { steps: 1, ms: 1, calls: [{ name: "list_issues" }] }])
      expect(savedToolBlock({ work }, undefined, [], "mobile")).toBeNull();
    expect(tools).not.toContain("chat.work.none");
    expect(tools).not.toContain("chat.work.see");
  });
});

describe("what agents did under each reply: the person's own setting, off by default", () => {
  test("off, a done reply draws no block and a saved one none outside its details; the live block stays", () => {
    const tools = source("ToolCalls.tsx");
    // Done and off: no call is "now", and a done reply draws nothing (its words are the reply; the messages it read no
    // longer show under it, ADR doug-0046 addendum).
    expect(tools).toContain("(done && !inDetails && !showsActivity(org)) ? null : toolNow(items);");
    expect(tools).toContain("if (inDetails || done) return null;");
    // Off, a saved reply's block shows only inside its "Ver detalhes" (ADR doug-0046).
    expect(tools).toContain(
      'useSavedToolBlock(meta, run.data, skipScreens, "mobile", inDetails || showsActivity(org))',
    );
    expect(tools).toContain("if (!block) return null;");
    // The cards that carry content or wait for a person aren't the tools' and stay in the row.
    const row = source("MessageRow.tsx");
    expect(row).toContain("<SecretCard");
    // Where it browsed and its desktop are step summaries (no picture): activity, gated like the tools (shown, or
    // folded behind "Ver detalhes").
    expect(row).toContain("const workShown = showsActivity(org);");
    expect(row).toContain("{workShown ? trailCards : null}");
    expect(row.match(/showsActivity/g)?.length).toBe(2);
  });

  test("Você has the row and its page, and a secret request's card shows without its text", () => {
    const me = readFileSync(join(import.meta.dir, "../../src/features/me/MeScreen.tsx"), "utf8");
    expect(me).toContain('onPress={() => open("/me/activity")}');
    const route = readFileSync(join(import.meta.dir, "../../app/(app)/me/activity.tsx"), "utf8");
    expect(route).toContain("<ActivityPage />");
    expect(source("logic.ts")).toMatch(/hidesBody = [^;]*secretRequestOf\(m\.meta\)/);
  });
});

describe("what an agent changed wraps whole, on a card as wide as its words", () => {
  test("a receipt's sentence and each line under it wrap whole, never cut with '…'; team checks wrap", () => {
    // No renderer for the phone's components in these tests: the line limits are read from the source.
    const receipts = source("Receipts.tsx");
    // The sentence, and the line every line under it is drawn with (its files, what it does alone, who undid it).
    const sentence = receipts.slice(receipts.indexOf("function Sentence("), receipts.indexOf("function ChangesSheet("));
    expect(sentence).not.toContain("numberOfLines");
    const under = receipts.slice(receipts.indexOf("const UnderLine = "), receipts.indexOf("function UndoneLine("));
    expect(under).not.toContain("numberOfLines");
    for (const line of ["lines.files", "lines.own", "lines.undone"])
      expect(receipts).toContain(`<${line === "lines.undone" ? "UndoneLine" : "UnderLine"} text={${line}} />`);
    expect(receipts).toContain(
      "<ChangesSheet row={r} channelId={m.channelId} title={title} under={under} close={sheet.close} />",
    );
    expect(source("TeamChecks.tsx")).not.toContain("numberOfLines");
  });

  test("a receipt's card, and the cards that look like it, are as wide as their words, up to the column", () => {
    for (const file of ["Receipts.tsx", "TeamChecks.tsx", "ReachLines.tsx"]) {
      const text = source(file);
      expect([file, text.includes('alignSelf: "flex-start",\n    maxWidth: "100%",')]).toEqual([file, true]);
      // A content-sized row collapses a `flex: 1` child to nothing: the words shrink instead.
      expect([file, /(fit|line|words|body): \{ flexShrink: 1, minWidth: 0/.test(text)]).toEqual([file, true]);
    }
    // The report offer keeps the column's width, as a request does: its report opening inside never widens it.
    const offer = source("FeedbackOffer.tsx");
    expect(offer).not.toContain('alignSelf: "flex-start"');
    expect(offer).toContain("body: { flex: 1, minWidth: 0 },");
  });

  test("a receipt is its sentence alone: no Desfazer, no Refazer, no time left, no clock", () => {
    const receipts = source("Receipts.tsx");
    for (const gone of ['t("agentActions.undo")', "agentActions.redo", "useAgentActions", "setInterval"])
      expect(receipts).not.toContain(gone);
    expect(receipts).not.toContain("RowButton");
    expect(receipts).not.toContain("ACT_LINE");
    // One undone elsewhere stays as history.
    expect(receipts).toContain("struck={Boolean(a.undoneAt)}");
    expect(receipts).toContain(
      "{lines.undone ? <UndoneLine text={lines.undone} /> : r.refs ? null : <CopyHook action={a} />}",
    );
  });

  test("a team check's icon stays outside its action line: Abrir goes under the words, from their edge", () => {
    const checks = source("TeamChecks.tsx");
    expect(
      ascending(
        at(checks, [
          "<LineIcon name={ICONS[targetKind(target)]}",
          "<View style={[ACT_LINE.row, styles.line]}>",
          "<RowAction",
        ]),
      ),
    ).toBe(true);
    expect(checks).not.toContain("styles.one, ACT_LINE.row");
  });

  test("they wear the tool block's card (the face a step up, a hairline), never the sunken gray of a pressed row", () => {
    for (const file of ["Receipts.tsx", "TeamChecks.tsx"]) {
      const text = source(file);
      expect(text).not.toContain("sunken");
      expect(text).toMatch(/backgroundColor: (c|colors)\.raised, borderColor: (c|colors)\.line2/);
    }
  });
});

describe("a shared approval card with actions approved ahead", () => {
  test("each waiting item says it approves a future action; an approved one says when and can be canceled", () => {
    const cards = source("cards.tsx");
    // Each item of a shared card is drawn by its own component, and uses useApprovalAnswer -> AskResult once decided.
    const start = cards.indexOf("function ApprovalGroupItem(");
    const group = cards.slice(start, cards.indexOf("\n/**\n * An approval in the conversation", start + 1));
    expect(group).toContain("<ApprovalAheadLine approval={a} />");
    expect(group).toContain("const answer = useApprovalAnswer(a);");
    const answerFn = cards.slice(
      cards.indexOf("function useApprovalAnswer("),
      cards.indexOf("function ApprovalGroupAsk("),
    );
    expect(answerFn).toContain('t("approval.ahead.scheduled"');
    expect(answerFn).toContain("cancelAhead.cancel(a.id)");
  });
});

describe("a stretch's pause on the phone (ADR 0089)", () => {
  test("waiting, a waiting pill with Continue tinted; once someone let them go on, a decided pill: who and when", () => {
    const card = source("../ai/StretchCard.tsx");
    const [doneAt, waitAt] = at(card, ["if (continued) {", "<AskWaiting"]);
    const done = card.slice(doneAt, waitAt);
    expect(done).toContain("<AskDone");
    expect(done).toContain('t("stretchCard.continuedByYou", { time })');
    expect(done).not.toContain("EventPillAction");
    const waiting = card.slice(waitAt);
    expect(waiting).not.toContain("continued");
    expect(waiting).toContain("forMe={may}");
    expect(waiting).toMatch(/<EventPillAction\s+key="continue"\s+primary/);
    expect(card).not.toContain("<Button");
  });
});

describe("a plan account on the phone (IA e uso › Contas): a row that opens", () => {
  const screen = source("../usage/UsageScreen.tsx");

  test("closed: its mark, name, plan and owner, one meter for the fullest window, the alert; it says it opens", () => {
    const row = screen.slice(...at(screen, ["function AccountRow(", "function AgentShares("]));
    const head = row.slice(...at(row, ["<Pressable", "</Pressable>"]));
    expect(head).toContain("accessibilityState={{ expanded: open }}");
    expect(
      ascending(
        at(head, ["<ProviderLogo", "accountName(t, account)", "{owner}", "text.short(line.top)", "line.alert"]),
      ),
    ).toBe(true);
    // Near its limit it starts open; every other one starts closed.
    expect(row).toContain('useState(line != null && line.state !== "ok")');
    // Nothing of the open row is drawn while it is closed.
    expect(row.indexOf("{open ? (")).toBeGreaterThan(row.indexOf("</Pressable>"));
  });

  test("open: bars split by agent, then one list, then when it renews and how old, then the month, then the way to the AI accounts screen", () => {
    const row = screen.slice(...at(screen, ["function AccountRow(", "function AgentShares("]));
    const body = row.slice(row.indexOf("{open ? ("));
    expect(
      ascending(
        at(body, ["brandOf(account)", "usage={splitUsage(", "{list}", "mobile.usageSheet.monthWorth", "mobile.ai.row"]),
      ),
    ).toBe(true);
    // The row already says where the plan stands: the meter doesn't say it again.
    expect(body).toMatch(/<PlanMeter\s+plain/);
    // Only its owner manages it, on the AI accounts screen.
    expect(body).toContain("account.mine && account.accountId ?");
    expect(row).not.toContain("account.agents.map");
    const list = screen.slice(...at(screen, ["function AgentShares(", "/** The API per agent:"]));
    // One line of words per agent, no column titles over them.
    expect(list).not.toContain("usageViews.thisMonth");
    expect(ascending(at(list, ["openAgentUsage(a.agentId)", "usageViews.moreAgents"]))).toBe(true);
    // "Usa agora" only for an agent using it now, never for the folded row; a share of the window, never tokens.
    expect(list).toContain("shareWords(t, i18n.language, window, a)");
    expect(list).toContain("shareWords(t, i18n.language, window, { share: shares.restShare })");
    // The renewal moves under the list, once.
    const parts = source("../usage/parts.tsx");
    expect(
      ascending(at(parts, ["!children ? (", "{children}\n      {children && renews ?", "text.updated(usage.at)"])),
    ).toBe(true);
  });

  test("no budget on plans alone: the API per agent, its spend by kind and the default budget wait for the API", () => {
    expect(screen).toContain("const usesApi = useWorkspaceUsesApi(orgId);");
    expect(screen).toContain("{usesApi ? <ApiCard data={data} /> : null}");
    expect(screen).toContain('{view === "summary" && allowed && usesApi && report.data ? (');
    expect(screen).toContain('{view === "summary" && allowed && usesApi ? <DefaultBudgetCard /> : null}');
    expect(screen).toContain("useUsageReport(orgId, allowed && usesApi)");
  });
});

describe("an approval card's layout", () => {
  const cards = source("cards.tsx");
  const fn = (name: string) => {
    const start = cards.indexOf(`function ${name}(`);
    const next = cards.indexOf("\nfunction ", start + 1);
    return next === -1 ? cards.slice(start) : cards.slice(start, next);
  };

  test("the buttons sit in one row under the item words: Aprovar and Recusar on a lone card; Aprovar, Aprovar sempre with its ⓘ, and Recusar on a grouped item", () => {
    const rows: [string, string[]][] = [
      ["ApprovalAsk", ['variant="primary"', 'label={t("mobile.approval.refuse")}']],
      [
        "ApprovalGroupItem",
        [
          'variant="primary"',
          "<ApproveAlwaysButton",
          "{info.button}",
          't("mobile.approval.refuse")',
          "</View>",
          "{info.text}",
        ],
      ],
    ];
    for (const [name, pieces] of rows) {
      const card = fn(name);
      const row = card.slice(card.indexOf("<View style={styles.itemActs}>"));
      expect([name, ascending(at(row, pieces))]).toEqual([name, true]);
      expect([name, row.slice(0, row.indexOf("</View>")).includes(" wide")]).toEqual([name, false]);
    }
    // One request's card has only Approve and Refuse: "Always approve" is a switch in the request's sheet.
    const ask = fn("ApprovalAsk");
    expect(ask.slice(...at(ask, ["foot={", "</AskFoot>"]))).not.toContain("ApproveAlways");
    expect(cards).toContain('itemActs: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }');
    // A grouped request stacks its title+chevron and WhereLine above its action buttons (ADR 0273).
    const item = fn("ApprovalGroupItem");
    expect(
      ascending(at(item, ["<View style={styles.itemTitle}>", "<WhereLine", "<View style={styles.itemActs}>"])),
    ).toBe(true);
    expect(item.slice(0, item.indexOf("<View style={styles.itemActs}>"))).not.toContain("numberOfLines");
    expect(item).toContain("<Spans inline={parseInline(ownWhy)} />");
    expect(cards).not.toContain("flexBasis: 160");
  });

  test("waiting requests of one kind in a row fold into one run: its head, Aprovar todos and Ver cada um", () => {
    const group = fn("ApprovalGroupAsk");
    for (const piece of [
      "approvalRuns(items)",
      't("approval.run.head"',
      't("approval.run.approve")',
      'label: t("approval.run.show")',
      "approveAlwaysAlso(items, a)",
    ])
      expect([piece, group.includes(piece)]).toEqual([piece, true]);
  });
});

describe("the secret card on the phone", () => {
  const card = source("SecretCard.tsx");

  test("people read its label: its internal name only binds the box", () => {
    expect(card.match(/\br\.name\b/g)).toHaveLength(1);
    expect(card).toContain("secretAad({ requestId: r.id, orgId, name: r.name, target: r.target })");
    expect(card).toContain("title: label");
    expect(card).toContain("accessibilityLabel={label}");
  });

  test("a refused send ends the card with the real reason and clears what was typed, unless only the computer is away", () => {
    const failed = card.slice(card.indexOf("const failed = async"), card.indexOf("const showNewer"));
    expect(failed.indexOf("secretRefusalKey(err)")).toBeLessThan(failed.indexOf("api.secrets.get(orgId, r.id)"));
    expect(failed).toContain("secretClosedBy(err, r, fresh)");
    expect(failed).toContain("done(closed)");
    expect(failed).toContain('t(fresh ? "secret.changed" : "secret.failed")');
    expect(card).toContain('if (!pending) setValue("");');
    expect(card).toContain('t("secret.seeNewer")');
  });

  test("the heading reads whole with inline SiteIcon mark, no encryption note, no deadline countdown (ADR 0273)", () => {
    const asks = source("asks.tsx");
    expect(card).toContain("heading={{");
    expect(card).toContain("mark: host ? <SiteIcon host={host} size={WHERE_MARK} /> : undefined");
    expect(card).not.toContain("ExpiryLine");
    expect(card).not.toContain("secretWhere");
    const heading = asks.slice(asks.indexOf("{heading ? ("), asks.indexOf("{lead && !folded"));
    expect(heading).not.toContain("numberOfLines");
    expect(asks).toContain("<WhereLine where={heading.where} mark={heading.mark} />");
    expect(asks).toContain("<Spans inline={parseInline(lead)} />");
    expect(asks).not.toContain("expiryRow");
  });
});

describe("a JSON block", () => {
  const files = (path: string) => readFileSync(join(import.meta.dir, "../../src/features/files", path), "utf8");

  test("reads formatted and wrapped, the text as written one press away, copy taking what shows", () => {
    const card = source("CodeCard.tsx");
    expect(card).toContain("isJsonLang(lang) ? formatJson(text) : null");
    expect(card).toContain("<RawToggle on={raw} onPress={() => setRaw((r) => !r)} />");
    expect(card).toContain("<CopyButton text={code} />");
    expect(card).toMatch(/\{pretty \? \(\s*<View style=\{styles\.body\}>\s*<CodeText lines=\{shown\} wrap \/>/);
    // Keys apart from the strings, in the web's colors.
    expect(card).toContain('kind === "property"');
  });

  test("a JSON file opens formatted too", () => {
    const viewer = files("DocumentViewer.tsx");
    expect(viewer).toContain("json={isJsonFile(info.name, info.mime)}");
    expect(viewer).toContain('<CodeText lines={highlightCode(raw ? text.data : formatted, "json")} wrap />');
  });
});

describe("an agent's offer card is done for everyone once it's done", () => {
  test("the skill library is read whatever the viewer may do, and anyone installs (a member as their own)", () => {
    const offer = readFileSync(join(import.meta.dir, "../../src/features/ai/OfferCard.tsx"), "utf8");
    const install = offer.slice(offer.indexOf("function InstallSkill("), offer.indexOf("\nfunction UpdateSkills("));
    expect(install).toContain("useSkills(orgId)");
    expect(install).toContain('action={t("actionCard.install_skill.open")}');
    // Its screen's row turns what installs on for the agent that posted it, as on the web.
    expect(install).toContain("openedFromCard({ url: card.url, agentId })");
    expect(install).toContain("&agent=");
  });

  test("Instalar skill's route keeps the agent only when that agent's card opened it, for the card's own link", async () => {
    const { openedFromCard, routeAgent } = await import("../../src/features/settings/install-from-card");
    const link = "https://github.com/acme/skills/tree/main/excel";
    // A link from outside the app that names an agent: the screen turns nothing on for it.
    expect(routeAgent(link, "a-dev")).toBeUndefined();
    openedFromCard({ url: link, agentId: "a-dev" });
    expect(routeAgent(link, "a-dev")).toBe("a-dev");
    expect(routeAgent("https://github.com/evil/skills", "a-dev")).toBeUndefined();
    expect(routeAgent(link, "a-other")).toBeUndefined();
    expect(routeAgent(link, undefined)).toBeUndefined();
    // The route hands the screen only what `routeAgent` keeps.
    const route = readFileSync(join(import.meta.dir, "../../app/(app)/settings/skills/new.tsx"), "utf8");
    expect(route).toContain("forAgentId={routeAgent(url, agent)}");
    // The shared installer handles previews, link changes and the checkbox (skill-install-properties).
    const screen = readFileSync(join(import.meta.dir, "../../src/features/settings/SkillsScreen.tsx"), "utf8");
    expect(screen).toContain("useSkillInstall(action,");
    expect(screen).toContain("agentId: forName ? forAgentId : undefined");
    expect(screen).toContain("read(initialUrl, true)");
    // Its row only for a live agent the server would turn it on for: not archived or gone.
    expect(screen).toContain("const forName = forAgentId ? dir.agentById.get(forAgentId)?.name : undefined;");
    // What a pick replaces, as the server marks it: an installed skill, or a removed one.
    expect(screen).toContain('c.replaces === "removed" ? "skills.pickReplacesRemoved" : "skills.pickReplaces"');
    expect(screen).toContain('if (tab === "github") return install.github()');
  });
});
