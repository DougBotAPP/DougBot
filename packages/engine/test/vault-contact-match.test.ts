import { describe, expect, test } from "bun:test";
import {
  asksForContactDetails,
  type BrowserReply,
  type ContactPlan,
  contactValue,
  formatPlanReport,
  formFieldOf,
  formInputs,
  nationalPhone,
  observeSnapshot,
  optionFor,
  planContactForm,
  runPlan,
  type ScreenAction,
  type ScreenSurface,
  sensitiveLabel,
  type VaultContactFields,
} from "../src";
import { browserSurface } from "../src/browser/surface";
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

/** A fake screen that shows what was typed, as a page does. */
function typingScreen(text: string, url?: string) {
  const screen = fakeScreen(text, { kind: "browser", ...(url ? { url } : {}) });
  const values = new Map<string, string>();
  const perform = screen.perform.bind(screen);
  screen.perform = async (action, options) => {
    if (action.kind === "fill" && "ref" in action.at) values.set(action.at.ref, action.text);
    screen.show(
      text
        .split("\n")
        .map((line) => {
          const value = values.get(/ref=(e\d+)/.exec(line)?.[1] ?? "");
          return value ? `${line}: ${value}` : line;
        })
        .join("\n"),
    );
    return perform(action, options);
  };
  return screen;
}

describe("the fill_contact step", () => {
  const judge = { name: "none", ask: () => Promise.reject(new Error("no judge")) };
  const contact = (used: (string | null)[]) => async () => ({
    fields: ANA,
    used: async (url: string | null) => {
      used.push(url);
    },
  });

  test("writes into fields only: never a click, a key or a password; the report carries no value", async () => {
    const screen = typingScreen(
      `- textbox "Email" [ref=e1]\n- textbox "Password" [ref=e2]\n- textbox "Phone" [ref=e3]\n- button "Pay now" [ref=e4]`,
      "https://shop.example/checkout",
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
    const screen = typingScreen(`- textbox "Reach me at" [ref=e1]\n- textbox "Password" [ref=e2]`);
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

/**
 * A Brazilian form that looks the address up from the postal code, as ViaCEP sites do: once the lookup lands (here,
 * while the fill waits for it) it writes the street over, fills the neighbourhood and the city, reveals the email and
 * locks the city.
 */
function cepForm(options: { traits?: Record<string, { type?: string; readOnly?: boolean }> } = {}) {
  const values: Record<string, string> = { e2: "", e3: "", e4: "", e5: "", e6: "+55", e7: "", e9: "" };
  let looked = false;
  const field = (label: string, ref: string, attrs = "") =>
    `- textbox "${label}" [${attrs}ref=${ref}]${values[ref] ? `: ${values[ref]}` : ""}`;
  const look = () =>
    observeSnapshot({
      url: "https://loja.example/cadastro",
      text: [
        field("Endereço", "e2"),
        field("CEP", "e3"),
        field("Bairro", "e4"),
        field("Cidade", "e5", looked ? "readonly, " : ""),
        field("Telefone", "e6"),
        field("Empresa", "e7"),
        ...(looked ? [field("E-mail", "e8")] : []),
        field("Complemento", "e9", "required, "),
      ].join("\n"),
    });
  const actions: ScreenAction[] = [];
  const surface: ScreenSurface = {
    kind: "browser",
    observe: async () => look(),
    async perform(action) {
      actions.push(action);
      if (action.kind === "pause" && values.e3 && !looked) {
        looked = true;
        Object.assign(values, { e2: "Rua das Flores", e4: "Centro", e5: "Campinas", e8: "" });
      }
      // The company box takes nothing, though it answers that it did (a read-only input).
      if (action.kind === "fill" && "ref" in action.at && action.at.ref !== "e7") values[action.at.ref] = action.text;
      return { ok: true, observation: look() };
    },
    ...(options.traits
      ? {
          async inputTraits(refs: string[]) {
            return new Map(
              refs.map((r) => [
                r,
                {
                  type: options.traits?.[r]?.type ?? "text",
                  autocomplete: "",
                  readOnly: !!options.traits?.[r]?.readOnly,
                },
              ]),
            );
          },
        }
      : {}),
  };
  return { surface, values, actions };
}

describe("a page that answers what is written", () => {
  const judge = { name: "none", ask: () => Promise.reject(new Error("no judge")) };
  const details: VaultContactFields = {
    address: "Rua das Flores, 123",
    city: "São Paulo",
    postalCode: "13010-000",
    phone: "+55 19 99999-8888",
    company: "Acme",
    email: "ana@acme.example",
  };
  const fill = (surface: ScreenSurface) =>
    runPlan(
      { judge, orgId: "o", surface, scope: "s", contact: async () => ({ fields: details, used: async () => {} }) },
      [{ do: "fill_contact", contact: "c1" }],
    );

  test("the saved address wins over the postal code's lookup; revealed fields are filled; the report is true", async () => {
    const page = cepForm();
    const report = await fill(page.surface);
    expect(page.actions[0]).toEqual({ kind: "fill", at: { ref: "e3" }, text: "13010-000" });
    // The street is the saved one again, number and all; the phone replaced the country code alone.
    expect(page.values).toMatchObject({ e2: "Rua das Flores, 123", e6: "+55 19 99999-8888", e8: "ana@acme.example" });
    // The city the page locked with its own answer is never typed over.
    expect(page.values.e5).toBe("Campinas");
    const c = report.steps[0]?.contact;
    expect(c?.filled.map((f) => f.ref)).toEqual(["e2", "e3", "e6", "e8"]);
    expect(c?.failed.map((f) => f.field)).toEqual(["city", "company"]);
    expect(c?.byPage.map((f) => f.field)).toEqual(["neighborhood"]);
    expect(c?.missing.map((f) => f.field)).toEqual(["address2"]);
    expect(c?.unplaced).toEqual([]);
    const said = formatPlanReport(report).summary;
    expect(said).toContain("Filled in by the page itself");
    expect(said).not.toContain("Flores");
  });

  test("a password input is never written, whatever its label says, and a read-only one isn't typed in", async () => {
    const page = cepForm({ traits: { e6: { type: "password" }, e7: { readOnly: true } } });
    await fill(page.surface);
    const typed = page.actions.flatMap((a) => (a.kind === "fill" && "ref" in a.at ? [a.at.ref] : []));
    expect(typed).not.toContain("e6");
    expect(typed).not.toContain("e7");
    const named = await runPlan(
      {
        judge,
        orgId: "o",
        surface: page.surface,
        scope: "s",
        contact: async () => ({ fields: details, used: async () => {} }),
      },
      [{ do: "fill_contact", contact: "c1", fields: { email: "e6" } }],
    );
    expect(named.stopped?.reason).toContain("contact details never go there");
  });

  test("a national phone mask gets the number without its country's code", async () => {
    const screen = { value: "" };
    const look = () =>
      observeSnapshot({ text: `- textbox "Celular" [ref=e1]${screen.value ? `: ${screen.value}` : ""}` });
    const surface: ScreenSurface = {
      kind: "browser",
      observe: async () => look(),
      async perform(action) {
        if (action.kind === "fill") {
          screen.value = action.text
            .replace(/\D/g, "")
            .slice(0, 11)
            .replace(/(\d{2})(\d{5})(\d{4})/, "($1) $2-$3");
        }
        return { ok: true, observation: look() };
      },
    };
    const report = await fill(surface);
    expect(screen.value).toBe("(19) 99999-8888");
    expect(report.steps[0]?.contact?.filled.map((f) => f.field)).toEqual(["phone"]);
    expect(nationalPhone("+1 (212) 555-0100")).toBe("(212) 555-0100");
    expect(nationalPhone("+351 912 345 678")).toBeNull();
    expect(nationalPhone("(19) 99999-8888")).toBeNull();
  });

  test("a mask that cuts a number is said, not counted as filled", async () => {
    const screen = { value: "" };
    const look = () =>
      observeSnapshot({ text: `- textbox "Celular" [ref=e1]${screen.value ? `: ${screen.value}` : ""}` });
    const surface: ScreenSurface = {
      kind: "browser",
      observe: async () => look(),
      async perform(action) {
        if (action.kind === "fill") screen.value = "(55) 19999-9988";
        return { ok: true, observation: look() };
      },
    };
    const report = await fill(surface);
    expect(report.steps[0]?.contact?.failed.map((f) => f.field)).toEqual(["phone"]);
    expect(report.stopped?.reason).toBe("the page didn't take any of the fields");
  });

  test("the agent's browser asks each field's own input for its type, autocomplete and read only", async () => {
    const asked: string[] = [];
    const attrs: Record<string, string> = {
      "@e1 type": "password",
      "@e2 autocomplete": "cc-number",
      "@e3 readonly": "",
    };
    const reply = (args: string[]): BrowserReply => ({
      ok: true,
      data: { value: attrs[`${args[1]} ${args[2]}`] ?? null },
    });
    const surface = browserSurface({
      link: {
        act: async (c) => reply(c.args),
        batch: async (list) => {
          expect(list.length).toBeLessThanOrEqual(40);
          asked.push(...list.map((c) => `${c.command} ${c.args.join(" ")}`));
          return list.map((c) => reply(c.args));
        },
        capture: async () => null,
      },
    });
    const refs = Array.from({ length: 15 }, (_, i) => `e${i + 1}`);
    const traits = await surface.inputTraits?.(refs);
    expect(asked.slice(0, 3)).toEqual(["get attr @e1 type", "get attr @e1 autocomplete", "get attr @e1 readonly"]);
    expect(asked).toHaveLength(45);
    expect(traits?.get("e1")).toEqual({ type: "password", autocomplete: "", readOnly: false });
    expect(traits?.get("e2")).toEqual({ type: "", autocomplete: "cc-number", readOnly: false });
    expect(traits?.get("e3")).toEqual({ type: "", autocomplete: "", readOnly: true });
    const inputs = formInputs(
      observeSnapshot({ text: `- textbox "Email" [protected, ref=e1]\n- textbox "City" [readonly, ref=e2]` }),
    );
    expect(inputs.map((i) => [i.sensitive, i.locked])).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  test("common Brazilian labels, an empty mask and a list that shows its own name", () => {
    for (const [label, field] of [
      ["Seu melhor e-mail", "email"],
      ["E-mail corporativo", "email"],
      ["Digite seu e-mail novamente", "email"],
      ["Rua e número", "address"],
      ["Nº do CPF", "document"],
    ]) {
      expect([label, formFieldOf(label as string) as string]).toEqual([label, field as string]);
    }
    const p = plan(
      `- textbox "Telefone" [ref=e1]: (__) _____-____
- combobox "Estado" [ref=e2]: UF (options: UF | RJ | SP)
- combobox "Cidade" [ref=e3]: Cidade (options: Cidade)`,
      { phone: "11 99999-8888", region: "SP" },
    );
    expect(summary(p)).toEqual({
      e1: ["phone", "fill", "11 99999-8888"],
      e2: ["region", "fill", "SP"],
      e3: ["city", "missing", null],
    });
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
      "Qual é o seu nome de usuário?",
      "What's your user name?",
      "Preciso do seu e-mail de acesso, qual é?",
      "Digite o PIN",
      "Type the number sent to your phone",
      "Digite o número que enviamos para o seu e-mail",
      "Digite o que chegou por SMS no seu telefone",
      "Abra o autenticador no seu telefone e digite os 6 dígitos",
      "Preencha seu telefone para a autenticação",
    ]) {
      expect([asked, asksForContactDetails(asked)]).toEqual([asked, false]);
    }
  });
});
