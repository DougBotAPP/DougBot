import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLOUD_SERVER } from "@dougbot/client/lib/server";
import { firstSignInStep, leavingServer, movedServer, offersDougDemo } from "../../src/features/auth/where";
import { mobileEn } from "../../src/i18n/keys.en";
import { mobilePtBR } from "../../src/i18n/keys.pt-BR";
import { offersDougWorkspace } from "../../src/lib/new-workspace";

const source = (file: string) => readFileSync(join(import.meta.dir, "../..", file), "utf8");

describe("Where is your DougBot? on the phone", () => {
  const choice = source("src/features/auth/WhereChoice.tsx");
  const flow = source("src/features/auth/AuthFlow.tsx");

  test("Google keeps the iPhone on the choice until the person selects Cloud or their own server", () => {
    expect(flow).toContain('providers={["google"]}');
    expect(flow).toContain("setChoosingServer(true)");
    expect(flow).toContain("if (choosingServer) return setChoosingServer(false)");
    expect(flow).toContain('t("mobile.auth.qr.email")');
    expect(choice).toMatch(/label=\{t\("mobile.auth.where.own"\)\}\s+onPress=\{onAddress\}/);
    expect(choice).toContain('signedIn ? "mobile.auth.where.cloud" : "mobile.auth.where.cloudSignIn"');
    expect(choice).toContain('label={t("mobile.auth.qr.scan")}');
    expect(choice).toContain("onPress={onScan}");
  });

  test("DougBot Cloud says who it is for before sign-in", () => {
    expect(choice).toContain('{t("mobile.auth.where.cloudFor")}');
    expect(choice).not.toMatch(/mobile\.auth\.where\.(recommended|perk)|hosting\.recommended/);
    expect(mobilePtBR.auth.where.cloudFor).toContain("convidado");
    expect(mobileEn.auth.where.cloudFor).toContain("invited");
  });

  test("where the code is waits behind one line, setup under everything", () => {
    expect(choice).toContain('{t("mobile.auth.where.findQr")}');
    expect(choice).toContain("accessibilityState={{ expanded: found }}");
    expect(choice).toContain(
      't("mobile.auth.qr.where", { settings: t("shell.settings"), pair: t("shell.openOnPhone") })',
    );
    expect(choice).toContain(
      '<AuthLink lead={t("mobile.auth.where.neither")} label={t("auth.flow.getServer")} onPress={onGet} />',
    );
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

  test("the Cloud's e-mail warns, before anything is typed, that it takes only companies set up there and invitees", () => {
    expect(flow).toContain('{step === "email" && onCloud && !purpose ? <CloudNotice /> : null}');
    expect(flow.indexOf("<CloudNotice />")).toBeLessThan(flow.indexOf("<AuthField"));
    const line = source("src/ui/auth/ServerLine.tsx");
    expect(line).toContain('t("mobile.auth.where.cloudOnly")');
    expect(source("src/i18n/keys.pt-BR.ts")).toContain("nem você foi convidado, seu e-mail não vai funcionar aqui.");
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
    expect(flow).toContain('const getOwn = () => setPreview("setup");');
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

describe("meeting Doug before sign-in", () => {
  const demo = source("src/features/auth/DougDemo.tsx");
  const flow = source("src/features/auth/AuthFlow.tsx");

  test("a fresh phone can try Doug from either first screen, even without any social providers", () => {
    for (const step of ["google", "where"] as const) {
      expect(offersDougDemo(step, null, false, null)).toBe(true);
      expect(offersDougDemo(step, "team.example.com", false, null)).toBe(false);
      expect(offersDougDemo(step, null, true, null)).toBe(false);
      expect(offersDougDemo(step, null, false, CLOUD_SERVER)).toBe(false);
    }
    expect(offersDougDemo("email", null, false, null)).toBe(false);
    expect(flow).toContain("onPress={tryDoug}");
    expect(flow).toContain("onDemo={tryDoug}");
    expect(source("src/features/auth/WhereChoice.tsx")).toContain("onPress={onDemo}");
  });

  test("the example is labelled on both results and never calls a server or reads an account", () => {
    expect(demo).toContain('progress={t("mobile.auth.demo.example")}');
    expect(demo).toContain('setResult("tasks")');
    expect(demo).toContain('setResult("draft")');
    expect(demo).toContain('accessibilityRole="checkbox"');
    expect(demo).not.toMatch(/@dougbot\/client|@\/lib\/|@\/providers\/|fetch\(|useQuery|TextInput/);
    for (const { auth } of [mobileEn, mobilePtBR]) {
      expect(auth.demo.example).toMatch(/fictional|fictícios/);
      expect(auth.demo.note).toContain("Lia");
      expect(auth.demo.message).toContain("Lia");
      expect(auth.demo.install).toContain("Caio");
    }
  });

  test("setup hands off the desktop address instead of reopening the phone download", () => {
    expect(demo).toContain("copyText(DOWNLOAD_URL)");
    expect(demo).toContain("onPress={onScan}");
    expect(demo).toContain("useAndroidBackDismiss(back)");
    expect(flow).toContain("onExit={() => setPreview(null)}");
    expect(flow).not.toContain("openLink(DOWNLOAD_URL)");
  });
});

describe("where Entrar opens", () => {
  const plain = { start: "in", invitation: false, viaEmail: false } as const;

  test("Google first on a fresh iPhone, preserving a known destination", () => {
    const phone = { ...plain, googleFirst: true };
    expect(firstSignInStep(phone)).toBe("google");
    for (const route of [{ moved: true }, { invitation: true }, { viaEmail: true }, { email: "ada@example.com" }])
      expect(firstSignInStep({ ...phone, ...route })).toBe("email");
  });

  test("other sign-ins ask where first", () => {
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
