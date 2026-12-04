import { describe, expect, test } from "bun:test";
import {
  asksForContactDetails,
  type ContactPlan,
  contactValue,
  formatPlanReport,
  formFieldOf,
  formInputs,
  observeSnapshot,
  optionFor,
  planContactForm,
  runPlan,
  sensitiveLabel,
  type VaultContactFields,
} from "../src";
import { acted, fakeScreen } from "./screen-fixtures";

/**
 * Filling a web form from a Vault contact (ADR 0144 §12): which field takes which detail, what is never touched, and
 * which questions for details are held until the Vault was looked at. Pure: no database.
 */

const ANA: VaultContactFields = {
  fullName: "Ana da Silva Souza",
  company: "Acme Ltda",
  document: "123.456.789-09",
  email: "ana@acme.example",
  phone: "+55 11 99999-8888",
  address: "Rua das Flores, 123",
  address2: "Apto 42",
  city: "São Paulo",
  region: "São Paulo",
  postalCode: "01310-100",
  country: "Brasil",
};

const FORM_PT = `- form "Cadastro"
  - textbox "Nome *" [ref=e1]
  - textbox "Sobrenome" [required, ref=e2]
  - textbox "CPF/CNPJ" [ref=e3]
  - textbox "E-mail" [ref=e4]
  - textbox "Telefone / Celular" [ref=e5]
  - textbox "CEP" [ref=e6]
  - textbox "Endereço" [ref=e7]
  - textbox "Complemento" [ref=e8]
  - textbox "Bairro" [ref=e9]
  - textbox "Cidade" [ref=e10]
  - combobox "Estado" [expanded=false, ref=e11]: Selecione
    - option "Selecione" [selected, ref=e12]
    - option "RJ - Rio de Janeiro" [ref=e13]
    - option "SP - São Paulo" [ref=e14]
  - combobox "País" [ref=e15]
    - option "Argentina" [selected, ref=e16]
    - option "Brazil" [ref=e17]
  - textbox "Senha" [ref=e18]
  - textbox "Código de verificação" [ref=e19]
  - textbox "Como nos conheceu?" [required, ref=e20]
  - button "Criar conta" [ref=e21]
- group "Cartão de crédito"
  - textbox "Nome" [ref=e22]
  - textbox "CEP" [ref=e23]`;

const plan = (text: string, contact: VaultContactFields = ANA) =>
  planContactForm(formInputs(observeSnapshot({ text, url: "https://shop.example/signup" })), contact);

const summary = (p: ContactPlan) =>
  Object.fromEntries(p.entries.map((e) => [e.input.ref, [e.field, e.state, e.action?.text ?? null]]));

describe("which field takes which detail", () => {
  test("labels in English and Portuguese", () => {
    const cases: [string, string][] = [
      ["Name", "fullName"],
      ["Full name *", "fullName"],
      ["Nome completo", "fullName"],
      ["First name", "firstName"],
      ["billing_first_name", "firstName"],
      ["lastName", "lastName"],
      ["Sobrenome", "lastName"],
      ["Company name", "company"],
      ["Razão social", "company"],
      ["Nome da empresa", "company"],
      ["Tax ID", "document"],
      ["CPF ou CNPJ", "document"],
      ["VAT number (optional)", "document"],
      ["E-mail", "email"],
      ["Company email", "email"],
      ["Confirme seu e-mail", "email"],
      ["Telefone (com DDD)", "phone"],
      ["Celular / WhatsApp", "phone"],
      ["Mobile phone number", "phone"],
      ["Street address", "address"],
      ["Endereço de entrega", "address"],
      ["Apt, suite, etc. (optional)", "address2"],
      ["Complemento", "address2"],
      ["Bairro", "neighborhood"],
      ["Town / City", "city"],
      ["State / Province", "region"],
      ["UF", "region"],
      ["ZIP code", "postalCode"],
      ["Código postal", "postalCode"],
      ["CEP", "postalCode"],
      ["Country/Region", "country"],
      ["País", "country"],
    ];
    for (const [label, field] of cases) expect([label, formFieldOf(label)]).toEqual([label, field]);
  });

  test("a label is matched whole: another person's, another thing's or an unknown one is left alone", () => {
    for (const label of [
      "Emergency contact name",
      "Nome da mãe",
      "Estado civil",
      "Tipo de documento",
      "Company type",
      "Phone country code",
      "Project name",
      "Search",
      "Message",
      "Company website",
      "Apelido",
    ]) {
      expect([label, formFieldOf(label)]).toEqual([label, null]);
    }
  });

  test("passwords, cards, codes and sign-in names are sensitive; postal and country codes are not", () => {
    for (const label of [
      "Password",
      "Senha",
      "Confirm password",
      "Card number",
      "Name on card",
      "cc-name",
      "CVV",
      "Security code",
      "Código de verificação",
      "Enter the 6-digit code",
      "OTP",
      "One-time passcode",
      "Email or username",
      "Usuário",
      "Chave Pix",
      "Número da conta",
      "Validade",
    ]) {
      expect([label, sensitiveLabel(label)]).toEqual([label, true]);
    }
    for (const label of ["CEP", "Código postal", "Zip code", "Country code", "Telefone (com DDD)", "E-mail"]) {
      expect([label, sensitiveLabel(label)]).toEqual([label, false]);
    }
  });

  test("a Brazilian sign-up form: split name, lists, what is missing, and nothing sensitive or in a card's group", () => {
    const p = plan(FORM_PT);
    expect(summary(p)).toEqual({
      e1: ["firstName", "fill", "Ana"],
      e2: ["lastName", "fill", "da Silva Souza"],
      e3: ["document", "fill", "123.456.789-09"],
      e4: ["email", "fill", "ana@acme.example"],
      e5: ["phone", "fill", "+55 11 99999-8888"],
      e6: ["postalCode", "fill", "01310-100"],
      e7: ["address", "fill", "Rua das Flores, 123"],
      e8: ["address2", "fill", "Apto 42"],
      e9: ["neighborhood", "missing", null],
      e10: ["city", "fill", "São Paulo"],
      e11: ["region", "fill", "SP - São Paulo"],
      e15: ["country", "fill", "Brazil"],
    });
    expect(p.unplaced).toEqual(["company"]);
    expect(p.otherRequired).toEqual(["e20"]);
  });

  test("an English form: what the contact lacks is missing, what is written stays, what says it already is left", () => {
    const p = plan(
      `- textbox "First name" [ref=e1]: Ana
- textbox "Last name" [ref=e2]
- textbox "Email" [ref=e3]: someone@else.example
- textbox "Phone" [required, ref=e4]
- textbox "Tax ID" [ref=e5]
- textbox "Company" [disabled, ref=e6]
- searchbox "City" [ref=e7]
- textbox "Zip code" [ref=e8]: 01310100`,
      { fullName: "Ana Souza", email: "ana@acme.example", postalCode: "01310-100", company: "Acme" },
    );
    expect(summary(p)).toEqual({
      e1: ["firstName", "already", null],
      e2: ["lastName", "fill", "Souza"],
      e3: ["email", "kept", null],
      e4: ["phone", "missing", null],
      e5: ["document", "missing", null],
      e8: ["postalCode", "already", null],
    });
    expect(p.unplaced).toEqual(["company"]);
  });

  test("a single-word name gives a first name only; a CPF never goes into a field for a CNPJ", () => {
    expect(summary(plan(`- textbox "Nome" [ref=e1]\n- textbox "Sobrenome" [ref=e2]`, { fullName: "Cher" }))).toEqual({
      e1: ["firstName", "fill", "Cher"],
      e2: ["lastName", "missing", null],
    });
    expect(summary(plan(`- textbox "CNPJ" [ref=e1]\n- textbox "CPF" [ref=e2]`))).toEqual({
      e1: ["document", "missing", null],
      e2: ["document", "fill", "123.456.789-09"],
    });
    expect(contactValue({ document: "12.ABC.345/01DE-35" }, "document", "CNPJ")).toBe("12.ABC.345/01DE-35");
  });

  test("the person's browser writes a list's options after its value", () => {
    const p = plan(
      `- combobox "State" [ref=e1]: Choose… (options: Choose… | California | New York)
- combobox "Country" [ref=e2]: United States (options: United States | Portugal)`,
      { region: "NY", country: "Atlantis" },
    );
    expect(summary(p)).toEqual({
      e1: ["region", "fill", "New York"],
      e2: ["country", "no_option", null],
    });
    expect(optionFor("country", "US", ["Estados Unidos", "Brasil"])).toBe("Estados Unidos");
  });

  test("a neighbourhood the address names as one, and a UF field's two letters", () => {
    expect(contactValue({ address2: "Apto 1, Bairro: Centro" }, "neighborhood")).toBe("Centro");
    expect(contactValue(ANA, "neighborhood")).toBeNull();
    expect(contactValue(ANA, "region", "UF")).toBe("SP");
    expect(contactValue(ANA, "region", "Estado")).toBe("São Paulo");
  });

  test("a table of rows takes a detail twice at most", () => {
    const rows = [1, 2, 3, 4].map((n) => `- textbox "Email" [ref=e${n}]`).join("\n");
    expect(plan(rows).entries.map((e) => e.input.ref)).toEqual(["e1", "e2"]);
  });
});

describe("the fill_contact step", () => {
  const judge = { name: "none", ask: () => Promise.reject(new Error("no judge")) };
  const contact = (used: (string | null)[]) => async () => ({
    fields: ANA,
    used: async (url: string | null) => {
      used.push(url);
    },
  });

  test("writes into fields only: never a click, a key or a password; the report carries no value", async () => {
    const screen = fakeScreen(
      `- textbox "Email" [ref=e1]\n- textbox "Password" [ref=e2]\n- textbox "Phone" [ref=e3]\n- button "Pay now" [ref=e4]`,
      { kind: "browser", url: "https://shop.example/checkout" },
    );
    const used: (string | null)[] = [];
    const report = await runPlan({ judge, orgId: "o", surface: screen, scope: "s", contact: contact(used) }, [
      { do: "fill_contact", contact: "c1" },
    ]);
    expect(acted(screen.actions)).toEqual([
      { kind: "fill", at: { ref: "e1" }, text: ANA.email as string },
      { kind: "fill", at: { ref: "e3" }, text: ANA.phone as string },
    ]);
    expect(used).toEqual(["https://shop.example/checkout"]);
    const f = formatPlanReport(report);
    expect(f.summary).toContain("Filled from the Vault: email (textbox e1), phone (textbox e3).");
    expect(f.summary).toContain("Missing: nothing this form asks of a contact.");
    expect(f.summary).not.toContain(ANA.email as string);
    expect(f.summary).not.toContain("99999");
  });

  test("a field the agent names takes the detail; a sensitive one is refused and nothing is written", async () => {
    const screen = fakeScreen(`- textbox "Reach me at" [ref=e1]\n- textbox "Password" [ref=e2]`, { kind: "browser" });
    const used: (string | null)[] = [];
    const deps = { judge, orgId: "o", surface: screen, scope: "s", contact: contact(used) };
    const refused = await runPlan(deps, [{ do: "fill_contact", contact: "c1", fields: { email: "e2" } }]);
    expect(refused.stopped?.reason).toContain("contact details never go there");
    expect(acted(screen.actions)).toEqual([]);
    expect(used).toEqual([]);
    const named = await runPlan(deps, [{ do: "fill_contact", contact: "c1", fields: { phone: "e1" } }]);
    expect(named.stopped).toBeUndefined();
    expect(acted(screen.actions)).toEqual([{ kind: "fill", at: { ref: "e1" }, text: ANA.phone as string }]);
  });

  test("a page with nothing to match, or a contact the run can't use, stops saying so", async () => {
    const screen = fakeScreen(`- textbox "Message" [ref=e1]`, { kind: "browser" });
    const deps = { judge, orgId: "o", surface: screen, scope: "s" };
    const nothing = await runPlan({ ...deps, contact: contact([]) }, [{ do: "fill_contact", contact: "c1" }]);
    expect(nothing.stopped?.reason).toContain("no field on the page asks for contact details");
    const refused = await runPlan({ ...deps, contact: async () => "No Vault contact like that." }, [
      { do: "fill_contact", contact: "c1" },
    ]);
    expect(refused.stopped?.reason).toBe("No Vault contact like that.");
    expect(acted(screen.actions)).toEqual([]);
  });
});

describe("a question for contact details", () => {
  test("is told apart from a choice, a sign-in, a code or anything else", () => {
    for (const asked of [
      "Qual é o seu nome completo?",
      "Qual o seu e-mail?",
      "Me passa o telefone e o endereço de entrega?",
      "Preciso do CPF para o cadastro, pode me informar?",
      "Qual o CEP?",
      "CNPJ?",
      "Seu telefone?",
      "What's your email address?",
      "Could you share your phone number and billing address?",
      "What is the postal code?",
      "Preencha seu endereço e telefone no formulário",
      "Please fill in your name and tax ID",
    ]) {
      expect([asked, asksForContactDetails(asked)]).toEqual([asked, true]);
    }
    for (const asked of [
      "Posso enviar o e-mail agora?",
      "Qual ambiente devo usar?",
      "Qual o código que chegou no seu telefone?",
      "What is the 2FA code sent to your email?",
      "Entre com seu e-mail e senha",
      "Sign in with your email",
      "Escaneie o QR code com o celular",
      "Solve the captcha",
      "Which email template do you prefer?",
      "Should I send the report by email or on WhatsApp?",
      "Do you want me to publish it?",
      "Approve the request on your phone",
      "What name should the file have?",
      "Qual o número do cartão?",
    ]) {
      expect([asked, asksForContactDetails(asked)]).toEqual([asked, false]);
    }
  });
});
