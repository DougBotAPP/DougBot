import { expect, test } from "bun:test";
import { resources } from "@dougbot/i18n";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import i18next from "i18next";
import { ApiError } from "../src/api/http";
import { type ActivityEntry, barFaces, barPhrase, barWords, lineStep, runElapsed } from "../src/lib/activity";
import { alwaysRoutineName } from "../src/lib/approval-words";
import { errorText, KNOWN } from "../src/lib/errors";
import { planMeterText } from "../src/lib/plan-usage";

function translate(lng: string) {
  const instance = i18next.createInstance();
  void instance.init({ lng, resources, fallbackLng: false, initAsync: false, interpolation: { escapeValue: false } });
  return instance.t.bind(instance);
}

test("shipped languages render new screens and failures without fallback and keep the supplied details", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    for (const value of ["A & B", "$&", "東京", "a.b / c"]) {
      const inputs = [
        // a934678eef
        ["lab.home.unread", {}],
        ["searchPage.recovery.during", { period: value }],
        ["searchPage.recovery.show", { results: `1${value}`, filter: `2${value}` }],
        ["origin.agentMemory", { name: value }],
        ["proposals.memoryTitle", { name: value }],
        // 6fbdc4e8f1, 9c91097c98
        ["editors.saved", { name: value }],
        ["editors.access.levelOf", { name: value }],
        ["agentPage.work.brain.connectPlan", {}],
        // 31131eb6e9
        ["receipts.retrying", {}],
        ["noAi.rightHand.cli_failed", { name: value }],
        ["agentPage.activity.errors.cli_failed", { brain: `1${value}`, detail: `2${value}` }],
        ["agentPage.activity.errors.cli_closed", { brain: value }],
        ["chat.body.no_ai_cli_failed", {}],
        // aa5fba49cd
        ["issues.columns.stageFull", { stage: value, max: 37 }],
        ["chat.body.calendar_proposal", { title: value }],
        ["machines.reasons.browser_unsupported", {}],
      ] as const;
      for (const [key, params] of inputs) {
        const text = t(key, { ...params, defaultValue: "" });
        expect(text, `${lang} ${key}`).not.toMatch(/^\s*$|\{\{/);
        for (const detail of Object.values(params)) expect(text, `${lang} ${key}`).toContain(String(detail));
      }
    }
  }
});

test("cbe20389d1 each locale distinguishes local checks from both AI options and names every new sector", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    for (const keys of [
      ["ronda.local", "ronda.modelAgent", "ronda.runNow"],
      ["ronda.sectors.drive", "ronda.sectors.approvals", "ronda.sectors.routines"],
      ["ronda.scheduleHelp", "ronda.model", "ronda.modelHelp", "connectFlow.routine.usesAi"],
    ]) {
      const labels = keys.map((key) => t(key, { defaultValue: "" }).trim());
      expect(labels, lang).not.toContain("");
      expect(new Set(labels).size, lang).toBe(keys.length);
    }
  }
});

// 7d62f9d2f1, a0083a7fa5. A workspace name does not imply a gender or an article.
test("search and the setup checklist use neutral Portuguese before every workspace name", () => {
  const t = translate("pt-BR");
  for (const org of ["Acme", "O Mercado", "A Agência", "A & B", "東京", "$1", "Finanças (BR)"]) {
    expect(t("searchPage.header.placeholder", { org })).toBe(`Buscar em ${org}`);
    expect(t("agentSetup.apps.todoNone", { org })).toEndWith(` de ${org}`);
    expect(t("agentSetup.apps.empty", { org })).toContain(` em ${org}`);
    expect(t("agentSetup.apps.emptyPersonal", { org })).toBe(t("agentSetup.apps.emptyPersonal"));
  }
});

// 4c7fc61de1. Every reason returned by moveAgentsFromMachine has its own text, even with fallback disabled.
test("switching a computer explains each skip in the chosen language, preserving the agent name", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    const reasons = new Set<string>();
    for (const key of ["not_found", "brain_unavailable", "forbidden", "other"] as const) {
      const reason = t(`outage.done.skip.${key}`, { defaultValue: "" });
      expect(reason.trim()).not.toBe("");
      reasons.add(reason);
      for (const name of ["Ana", "$&", "A & B", "李"])
        expect(t("outage.done.skipped", { name, reason })).toContain(name);
    }
    expect(reasons.size).toBe(4);
  }
});

// 434d681063. A routine that has no display name still begins the note with a sentence.
test("only a routine permission supplies the unnamed routine as a subject", () => {
  for (const lang of ["en", "pt-BR"]) {
    const t = translate(lang);
    for (const routineId of ["r", "constructor", "__proto__"]) {
      const action = { tool: "send", actions: ["send"] };
      expect(alwaysRoutineName(t, { approveAlways: action })).toBeNull();
      const routine = alwaysRoutineName(t, { origin: null, approveAlways: { ...action, routineId } });
      expect(routine).toMatch(/^\p{Lu}/u);
      expect(t("approval.always.noteRoutine", { routine, actions: "X" })).toStartWith(String(routine));
    }
  }
});

// The client side of these fixes. A known refusal keeps its own reason even when its HTTP status changes.
const refusals = {
  "agent.browser_access": "errors.rightHand.browserAccess", // 2bd45c8bae
  "google_doc.no_editor": "errors.connector.googleDocNoEditor", // e47eb94dc1
  "routine.action_on_card": "errors.routine.actionOnCard", // 7d752d644a
  "portal.portal_required": "portal.policy.requiredError", // 3b261a2353
  // a76b3c3277
  "portal.invalid_domain": "portalClients.brand.writeError",
  "portal.invalid_logo": "portalClients.brand.logoError",
  "skill.teach_sensitive": "skills.teach.sensitive",
  "skill.teach_unclear": "skills.teach.unclear",
  "skill.teach_vision": "skills.teach.vision",
  "whatsapp.sale_amount": "errors.whatsapp.saleAmount",
  "aiGov.denyNotCuttable": "aiGov.errors.denyNotCuttable", // c95d59908c
  "agent_group.ambiguous": "errors.agentGroup.ambiguous", // 1a60a99a7b
  "connector.headers_unreadable": "errors.connector.headersUnreadable", // bebd30f913
  "machine.cli_outdated": "errors.said.updateComputerApp", // 7b7fd2e1be
  "join.link_full_approval": "errors.join.linkFullApproval", // 94eca6c7a3
  "action_card.changed": "errors.said.changed", // 215c339b75
  "device.spill_owner_only": "errors.device.spillOwnerOnly", // ed083824e0
  "browser_profile.tool_off": "browser.profiles.toolOff", // 62581e11ca
  "browser_profile.unavailable": "browser.profiles.notOpened",
  "wiki.github_no_notes": "errors.wiki.githubNoNotes", // be8725b201
  "wiki.github_too_large": "errors.wiki.githubTooLarge",
  "mission.codex_windows": "errors.mission.codexWindows", // b9be7d4492
  "widget.waiting": "widgets.wait.planUnknown", // 40fdd7a29b
  "machine.pause_past": "errors.machine.pausePast", // 79ca0c91db
  "widget.needs_ai": "dashboards.errors.needsAi", // 99bd32706d
  "issue_project.archived": "errors.issue.projectArchived", // aef42d7b70
  "issue_project.too_many": "errors.issue.projectsFull",
  "feedback.files_gone": "errors.feedback.filesGone", // fcfb95215d
  "feedback.files_pending": "errors.feedback.filesPending",
  "run.not_restartable_voice": "errors.run.notRestartableVoice", // 17a0d551b9
  "github_event.not_found": "errors.said.gone", // 14633ae832
  "github_event.agent_not_here": "errors.routine.agentNotInChannel",
  "action_card.not_found": "errors.said.gone", // 8e94104ce1
  "action_card.asked": "errors.said.alreadyDone",
  "action_card.decided": "errors.said.alreadyDone",
  "github_app.installed_outside": "githubApp.installedOutside", // d6f96c9574
  "calendar.not_invited": "errors.said.notInvited", // d4a0348250
  "machine.updates_itself": "errors.said.computerUpdatesItself", // fb31372977
  "issue_column.stage_full": "errors.issue.stageFull", // 78b7e7d614
  "block.spec": "errors.said.blockSpec", // f2f8faf2fb
  "account.login_not_found": "errors.said.gone", // 165016dc0a
  "account.not_found": "errors.said.gone",
  "account.invalid": "errors.said.gone",
  "credential.in_use": "settings.keyInUse", // b3f49f17d3
  "credential.default": "settings.removeDefaultBlocked",
  "account.method_unsupported": "errors.machine.accountMethodUnsupported", // 2d14a663b7
  "skill.repo_too_large": "errors.skill.repoTooLarge", // 0d02c68c3d
  "skill.no_frontmatter": "errors.skill.noFrontmatter",
  "skill.body_too_long": "errors.skill.bodyTooLong",
  "agent.not_owner": "errors.agent.ownerOrAdmin", // 526df12f9d
  "usage_queue.cancel_forbidden": "errors.agent.ownerOrAdmin",
  "agent.details_hidden": "errors.agent.detailsHidden",
  "routine.continue_extra_used_up": "errors.routine.continueExtraUsedUp", // 27c5dce14d
  "run.continue_extra_used_up": "errors.routine.continueExtraUsedUp",
  "routine.act_take_over": "errors.routine.actTakeOver", // 60d7ef9444
  "mail.account_not_found": "errors.mail.accountNotFound", // d3fd9ee76a
  "mail.from_not_mailbox": "errors.mail.fromNotMailbox",
  "skill.invalid_name": "errors.skill.invalidName", // a605a30274
  "skill.invalid_description": "errors.skill.invalidDescription",
  "skill.too_large": "errors.skill.tooLarge",
  "github.repo_missing": "errors.github.repoMissing", // 98e165589b
  "github.ref_missing": "errors.github.refMissing",
  "github.limited": "errors.github.limited",
  "agent_group.not_found": "errors.agentGroup.notFound", // bab23f4dbd
  "agent_group.too_many": "errors.agentGroup.tooMany",
  "org.create_unpaid": "standing.createInactive", // e390bc154b
  "join.link_busy": "errors.join.linkBusy", // 052d3cc197
  "machine.managed_access": "computerSetup.managedAccess", // acb6c2aeaa
  "run.not_restartable": "errors.run.notRestartable", // 209e9f421c
  "routine.creator_cannot_post": "errors.routine.creatorCannotPost", // 1c636e9697
  "routine.take_over_no_access": "errors.routine.takeOverNoAccess",
  "routine.agent_not_in_channel": "errors.routine.agentNotInChannel",
} as const;

test("the specific refusal wins over status and server prose in every language", () => {
  const params = {
    name: "A & B",
    address: "example@example.org",
    machineName: "Mac",
    agentName: "Ada",
    agents: "Ana",
    max: 42,
    size: 50,
    files: 56,
    repo: "org/repo",
    ref: "v1",
    count: 2,
    stage: "Later",
  };
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    for (const [code, key] of Object.entries(refusals)) {
      const expected = t(key, {
        ...params,
        name: code === "widget.waiting" ? params.agentName : params.name,
        machine: params.machineName,
        defaultValue: "",
      });
      expect(expected, `${lang} ${key}`).not.toMatch(/^\s*$|\{\{/);
      for (const status of [403, 409, 429, 503]) {
        expect(errorText(t, new ApiError(status, code, "RAW", params), lang), `${lang} ${code}`).toBe(expected);
      }
    }
  }
});

test("incomplete details never show a placeholder, a key or a file size as a limit on something else", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    for (const [code, key] of Object.entries(KNOWN)) {
      const said = errorText(t, new ApiError(403, code, "RAW"), lang);
      expect(said, `${lang} ${code}`).not.toMatch(/^\s*$|\{\{|RAW/);
      expect(said).not.toBe(key);
    }
    for (const code of ["connector.headers_too_many", "validation.too_long", "artifact.too_many_files"]) {
      expect(errorText(t, new ApiError(403, code, "RAW", { maxMb: 83 }), lang)).toBe(t("common.notAllowed"));
    }
  }
});

// 665d6e4bf7, 437cc9bac7, 9609022591. Preserve supplied limits and names. A missing owner or computer gets its own words.
test("details are interpolation data, independent of the translator's settings", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    const refusal = (code: string, params: Record<string, unknown>) =>
      errorText(t, new ApiError(403, code, "RAW", params), lang);
    for (const maxMb of [1, 17, 50, 256])
      expect(refusal("artifact.file_too_large", { maxMb })).toBe(t("errors.artifact.fileTooLarge", { max: maxMb }));
    for (const name of ["", "  ", "Ana", "$&", "{{limit}}", "東京"]) {
      const address = "box@example.org";
      const params = { name, ownerName: name, address, returnDetails: true, lng: "en" };
      expect(refusal("machine.paused", params)).toBe(
        t("errors.machine.paused", { name: name.trim() ? name : t("errors.machine.thisComputer") }),
      );
      expect(refusal("mail.owner_only", params)).toBe(
        t(name.trim() ? "errors.mail.ownerOnly" : "errors.mail.ownerOnlyUnknown", { address, ownerName: name }),
      );
    }
  }
});

// dcfd292376, 369899614c. Collapsing the working bar must preserve the order and words of both human activities.
test("split working phrases reassemble in every locale and typing retains a face among agents", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    for (let n = 0; n <= 4; n++)
      for (let typing = 0; typing <= 3; typing++)
        for (let recording = 0; recording <= 2; recording++) {
          const entries: ActivityEntry[] = Array.from({ length: n + typing + recording }, (_, i) => ({
            id: String(i),
            name: ["Ada", "小林", "Bia", "$1"][i % 4] ?? "",
            type: i < n ? "agent" : "person",
            activity: { kind: i < n ? "thinking" : i < n + typing ? "typing" : "recordingVoice" },
          }));
          expect(barWords(t, entries).join(""), lang).toBe(barPhrase(t, entries));
          const faces = barFaces(entries);
          expect(faces.length).toBeLessThanOrEqual(3);
          expect(faces.some((e) => e.type === "person")).toBe(typing > 0 && recording === 0);
        }
  }
});

// aa103a45e8, 19d7082459. Localized steps use the bar verbs and count this period of work.
test("an explicit line wins over a generated step and restarting work resets its clock", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    for (const [kind, verb] of [
      ["files", "readingDrive"],
      ["coding", "runningCode"],
      ["browsing", "browsing"],
      ["wiki", "writingWiki"],
      ["data", "queryingDatabase"],
      ["computer", "usingScreen"],
    ] as const) {
      const line = { by: "auto" as const, kind, subject: null, until: null, text: null, emoji: null };
      expect(lineStep(t, line)).toBe(t(`chat.activity.${verb}`));
      expect(lineStep(t, { ...line, text: "custom" })).toBeNull();
    }
    for (const elapsed of [-1, 0, 1999, 2000, 59999, 60000, 61000, 3600000]) {
      const seconds = Math.floor(elapsed / 1000);
      const expected =
        seconds < 2
          ? null
          : seconds < 60
            ? t("run.elapsedSeconds", { n: seconds })
            : t("run.elapsedMinutes", { m: Math.floor(seconds / 60), s: seconds % 60 });
      expect(runElapsed(t, { startedAt: 1, workingSince: 100000 }, 100000 + elapsed)).toBe(expected);
    }
  }
});

// db25d0af54. The runner reports these two windows by English label, even on a translated client.
test("plan windows translate recognized rows and preserve custom labels literally", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    const meter = planMeterText(t, lang);
    for (const style of ["short", "window"] as const) {
      for (const [label, key] of [
        ["Extra usage", "extraUsage"],
        ["OAuth apps", "oauthApps"],
      ] as const) {
        const expected = t(`aiAccounts.usage.${style}.${key}`, { defaultValue: "" });
        expect(expected).not.toBe("");
        expect(meter[style]({ kind: "other", label })).toBe(expected);
        expect(meter[style]({ kind: "monthly", label })).toBe(t(`aiAccounts.usage.${style}.monthly`));
      }
      for (const label of [...Object.getOwnPropertyNames(Object.prototype), "Personal $&", "Extra usage 2", "自定义"]) {
        expect(meter[style]({ kind: "other", label })).toBe(label);
      }
    }
  }
});

// 6703a09a8b, f6f9aca3fd
test("the browser subtitle leaves login details to help and tool errors preserve the connector reason", () => {
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    const help = t("browser.inCard.closedHelp");
    const title = t("browser.inCard.subClosed");
    expect(help.trim()).not.toBe("");
    expect(title).not.toContain(help);
    expect(title).not.toMatch(/[.。]/);
    for (const reason of ["timeout", "403 / A & B", "$&", "接続"]) {
      const line = t("toolReview.unreadable", { reason });
      expect(line.split(reason)).toHaveLength(2);
      expect(line).not.toMatch(/\b(server|servidor|serveur)\b/i);
    }
  }
});

// bfabc11e61. A refusal must direct the person to the private request in both entry points.
test("secret refusals offer private entry without echoing any submitted detail", () => {
  const privateWord = {
    en: "privately",
    "pt-BR": "em particular",
    es: "en privado",
    fr: "en privé",
    de: "privat",
    it: "in privato",
    nl: "privé",
    ja: "非公開",
    ko: "비공개",
    "zh-Hans": "私下",
    id: "pribadi",
    tr: "özel",
    pl: "prywat",
    ru: "приват",
  };
  for (const lang of LOCALE_CODES) {
    const t = translate(lang);
    for (const code of ["block.secret", "marketplace.contains_secret"]) {
      for (const status of [400, 403, 422]) {
        const message = errorText(t, new ApiError(status, code, "RAW", { value: "RAW" }), lang);
        expect(message).not.toContain("RAW");
        expect(message).toContain(privateWord[lang]);
      }
    }
  }
});
