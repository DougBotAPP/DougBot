import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLOUD_SERVER } from "@dougbot/client/lib/server";
import { firstSignInStep } from "../../src/features/auth/where";
import { mobileEn } from "../../src/i18n/keys.en";
import { mobilePtBR } from "../../src/i18n/keys.pt-BR";
import { offersDougWorkspace } from "../../src/lib/new-workspace";

const source = (file: string) => readFileSync(join(import.meta.dir, "../..", file), "utf8");

/** DougBot is launched self-hosted (docs/adr/doug-0060-animations.md, addendum 2026-12-05). */
describe("Where is your DougBot? on the phone", () => {
  const choice = source("src/features/auth/WhereChoice.tsx");
  const flow = source("src/features/auth/AuthFlow.tsx");

  test("one way offered: one's own server, by its QR code or its address; nothing recommended", () => {
    expect(choice).toContain('label={t("mobile.auth.qr.scan")} onPress={onScan}');
    expect(choice).toContain('label={t("mobile.auth.scan.typeAddress")} onPress={onAddress}');
    expect(choice).not.toMatch(/mobile\.auth\.where\.(cloud|recommended|perk)|hosting\.recommended|onCloud/);
    for (const words of [mobilePtBR.auth.where, mobileEn.auth.where])
      expect(Object.keys(words).sort()).toEqual(["lead", "own", "ownText", "tagline", "title"]);
  });

  test("DougBot's own server is one quiet line, for who has an account there: it only signs in", () => {
    expect(choice).toMatch(
      /<AuthLink\s+quiet\s+label=\{t\("hosting\.haveAccount", \{ host: serverHost\(CLOUD_SERVER\) \}\)\}/,
    );
    expect(flow).toContain("const makesAccounts = signUpHere(config.data?.cloud, access !== undefined);");
    expect(flow).toContain("go(lookUpStep(found, usable, makesAccounts));");
    expect(flow).toContain('t("auth.flow.emailLeadSignIn", { server: serverHost(server) })');
  });

  test("an e-mail with no account there is told why, as the server says its sign-up is, with the way on", () => {
    expect(flow).toContain('t(config.data.signupOpen ? "auth.flow.closedNoSignUp" : "auth.flow.closedInvite", {');
    expect(flow).toContain('label={t(config.data?.cloud ? "auth.flow.ownServer" : "auth.flow.otherServer")}');
    expect(flow).toContain('<Button variant="secondary" wide label={t("auth.flow.getServer")} onPress={getOwn} />');
    expect(flow).toContain('openLink(helpUrl("install-on-a-server", i18n.language))');
  });

  test("the sign-in's Trocar goes to one's own server, and no sheet recommends the Cloud", () => {
    expect(source("src/ui/auth/ServerLine.tsx")).toContain('onPress={() => router.push("/scan")}');
    for (const gone of ["src/features/auth/WhereSheet.tsx", "app/(auth)/where.tsx"])
      expect(existsSync(join(import.meta.dir, "../..", gone))).toBe(false);
  });

  test("a new workspace on DougBot's server is offered only to who is signed in there", () => {
    expect(offersDougWorkspace([])).toBe(false);
    expect(offersDougWorkspace(["https://team.example.com"])).toBe(false);
    expect(offersDougWorkspace(["https://team.example.com", CLOUD_SERVER])).toBe(true);
    expect(offersDougWorkspace([`${CLOUD_SERVER}#u-2`])).toBe(true);
    expect(source("src/features/me/WorkspacesPages.tsx")).toContain("{offersDougWorkspace(signedInServers()) ? (");
  });
});

describe("where Entrar opens", () => {
  const plain = { start: "in", invitation: false, viaEmail: false } as const;

  test("nothing said: the computer's QR code first", () => {
    expect(firstSignInStep(plain)).toBe("qr");
    expect(firstSignInStep({ ...plain, email: "" })).toBe("qr");
  });

  test("a new phone asks where its DougBot is first, once; asked before, the QR code as always", () => {
    expect(firstSignInStep({ ...plain, chosen: false })).toBe("where");
    expect(firstSignInStep({ ...plain, chosen: true })).toBe("qr");
    // Something already says where to go: no question.
    expect(firstSignInStep({ ...plain, chosen: false, email: "ada@team.com" })).toBe("email");
    expect(firstSignInStep({ ...plain, chosen: false, invitation: true })).toBe("email");
    expect(firstSignInStep({ ...plain, chosen: false, start: "up" })).toBe("email");
  });

  test("the e-mail first when something already says it is the way", () => {
    expect(firstSignInStep({ ...plain, start: "up" })).toBe("email");
    expect(firstSignInStep({ ...plain, email: "ada@team.com" })).toBe("email");
    expect(firstSignInStep({ ...plain, invitation: true })).toBe("email");
    expect(firstSignInStep({ ...plain, viaEmail: true })).toBe("email");
  });
});
