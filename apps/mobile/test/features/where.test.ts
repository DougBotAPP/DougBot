import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLOUD_SERVER } from "@dougbot/client/lib/server";
import { firstSignInStep, leavingServer, movedServer } from "../../src/features/auth/where";
import { mobileEn } from "../../src/i18n/keys.en";
import { mobilePtBR } from "../../src/i18n/keys.pt-BR";
import { offersDougWorkspace } from "../../src/lib/new-workspace";

const source = (file: string) => readFileSync(join(import.meta.dir, "../..", file), "utf8");

/**
 * DougBot is launched self-hosted (docs/adr/doug-0060-animations.md, addenda 2026-12-05 and 2026-12-06): the first
 * question is two doors of one size, one's own server first, and DougBot Cloud, which only signs in who was invited.
 */
describe("Where is your DougBot? on the phone", () => {
  const choice = source("src/features/auth/WhereChoice.tsx");
  const flow = source("src/features/auth/AuthFlow.tsx");

  test("two doors of one size: one's own server (its QR code or its address) and DougBot Cloud", () => {
    expect(choice).toContain('label={t("mobile.auth.qr.scan")} onPress={onScan}');
    expect(choice).toContain('label={t("mobile.auth.scan.typeAddress")} onPress={onAddress}');
    expect(choice).toContain('<Door icon="server" lime name={t("mobile.auth.where.own")}');
    expect(choice).toContain(
      '<Door icon="cloud" name={t("mobile.auth.where.cloud")} text={t("mobile.auth.where.cloudText")}>',
    );
    // Nothing recommends the Cloud: its door is the second, its button not the main one, and it says it is by invitation.
    expect(choice.indexOf('icon="server"')).toBeLessThan(choice.indexOf('icon="cloud"'));
    expect(choice).toContain(
      '<Button variant="secondary" wide label={t("mobile.auth.where.cloudSignIn")} onPress={onCloud} />',
    );
    expect(choice).not.toMatch(/mobile\.auth\.where\.(recommended|perk)|hosting\.recommended/);
    expect(mobilePtBR.auth.where.cloudText).toContain("convidado");
    expect(mobileEn.auth.where.cloudText).toContain("Invitation only");
  });

  test("someone with neither (a curious download from a store) is told how to get their own, free", () => {
    expect(choice).toContain('{t("mobile.auth.where.neither")}');
    expect(choice).toContain('<AuthLink label={t("auth.flow.getServer")} onPress={onGet} />');
  });

  test("a server of one's own already set: its door goes on there, another one a tap away", () => {
    expect(choice).toContain('label={t("mobile.auth.where.ownContinue", { host: current })}');
    expect(choice).toContain('label={t("mobile.auth.where.ownOther")} onPress={onOther}');
    expect(flow).toContain("const ownNow = onCloud ? null : serverHost(server);");
  });

  test("the e-mail says where it goes over the question, and its foot goes back to the two doors", () => {
    expect(flow).toContain('place={step === "email" ? <ServerTag /> : undefined}');
    expect(flow).toContain("<AuthFootLine onSwitch={switchServer} />");
    expect(flow).toContain('const switchServer = () => go("where");');
  });

  test("on DougBot Cloud the apps only sign in", () => {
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

  test("no sheet recommends the Cloud", () => {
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

  test("every sign-in asks where first: the two doors, never the e-mail on a server nobody chose", () => {
    expect(firstSignInStep(plain)).toBe("where");
    expect(firstSignInStep({ ...plain, email: "" })).toBe("where");
  });

  test("the e-mail first when something already says it is the way", () => {
    expect(firstSignInStep({ ...plain, start: "up" })).toBe("email");
    expect(firstSignInStep({ ...plain, email: "ada@team.com" })).toBe("email");
    expect(firstSignInStep({ ...plain, invitation: true })).toBe("email");
    expect(firstSignInStep({ ...plain, viaEmail: true })).toBe("email");
  });
});

describe("a door chosen, then the server changes", () => {
  test("the sign-in that mounts on the new server opens on the e-mail, once", () => {
    leavingServer("https://team.example.com");
    expect(movedServer(CLOUD_SERVER)).toBe(true);
    // Read once: the next sign-in asks where again.
    expect(movedServer(CLOUD_SERVER)).toBe(false);
    expect(firstSignInStep({ start: "in", invitation: false, viaEmail: false, moved: true })).toBe("email");
  });

  test("back from the QR code or the address without a new server: the doors still", () => {
    leavingServer(CLOUD_SERVER);
    expect(movedServer(CLOUD_SERVER)).toBe(false);
  });
});
