import type { AppShellConfig } from "@dougbot/client/lib/local-app-shell";
import { el } from "./dom";
import type { Post } from "./main";

/** The ways into an app, on its gate and over it: the team's account, a code by email, an invitation's link. */
export function signInCard(config: AppShellConfig, post: Post, here: () => string, entered: () => void): HTMLElement {
  const { words, signIn, base } = config;
  const say = (code: string) => words.errors[code] ?? words.errors.generic ?? "";
  const guests = signIn.email || signIn.invite;
  const alert = el("p", { class: "sh-error", role: "alert", hidden: true });
  const fail = (message: string | null) => {
    alert.textContent = message ?? "";
    alert.hidden = !message;
  };

  const member = el(
    "a",
    {
      class: signIn.email ? "sh-btn sh-btn--wide" : "sh-btn sh-btn--main sh-btn--wide",
      href: `${base}/_doug/auth/start`,
    },
    words.member,
  );
  // At the click: the app may have moved since the card opened.
  member.addEventListener("click", () => {
    member.setAttribute("href", `${base}/_doug/auth/start?${new URLSearchParams({ return: here() })}`);
  });
  if (!signIn.email) {
    const note = guests ? el("p", { class: "sh-soft" }, words.noEmail) : null;
    return el("div", { class: "sh-ways" }, member, note);
  }

  const stage = el("div", { class: "sh-stage" });
  const busy = (form: HTMLFormElement, on: boolean) => {
    for (const control of form.elements) (control as HTMLButtonElement).disabled = on;
    form.toggleAttribute("aria-busy", on);
  };
  const submit = (
    form: HTMLFormElement,
    send: () => Promise<{ ok: true } | { ok: false; code: string }>,
    then: () => void,
  ) =>
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      fail(null);
      busy(form, true);
      void send().then((answer) => {
        busy(form, false);
        if (answer.ok) return then();
        fail(say(answer.code));
        form.querySelector("input")?.focus();
      });
    });

  const askEmail = (email = "") => {
    const input = el("input", {
      id: "sh-email",
      class: "sh-input",
      type: "email",
      name: "email",
      autocomplete: "email",
      inputmode: "email",
      placeholder: words.emailExample,
      required: true,
      maxlength: 254,
    });
    input.value = email;
    const form = el(
      "form",
      { class: "sh-form" },
      el("label", { for: "sh-email" }, words.email),
      input,
      el("button", { class: "sh-btn sh-btn--main sh-btn--wide", type: "submit" }, words.sendCode),
    );
    submit(
      form,
      () => post("auth/otp/request", { email: input.value }),
      () => askCode(input.value.trim()),
    );
    stage.replaceChildren(form);
  };
  const askCode = (email: string) => {
    const input = el("input", {
      id: "sh-code",
      class: "sh-input sh-input--code",
      name: "code",
      autocomplete: "one-time-code",
      inputmode: "numeric",
      pattern: "[0-9 ]{6,8}",
      required: true,
      maxlength: 8,
    });
    const form = el(
      "form",
      { class: "sh-form" },
      el(
        "p",
        { class: "sh-soft", role: "status" },
        words.codeSent.replace("{email}", () => email),
      ),
      el("label", { for: "sh-code" }, words.code),
      input,
      el("button", { class: "sh-btn sh-btn--main sh-btn--wide", type: "submit" }, words.enter),
      el(
        "div",
        { class: "sh-acts" },
        el(
          "button",
          {
            class: "sh-btn",
            type: "button",
            onclick: () => {
              fail(null);
              void post("auth/otp/request", { email }).then((answer) => {
                if (!answer.ok) fail(say(answer.code));
              });
            },
          },
          words.anotherCode,
        ),
        el(
          "button",
          {
            class: "sh-btn",
            type: "button",
            onclick: () => {
              fail(null);
              askEmail(email);
              stage.querySelector("input")?.focus();
            },
          },
          words.anotherEmail,
        ),
      ),
    );
    submit(form, () => post("auth/otp/verify", { email, code: input.value.replace(/\D/g, "") }), entered);
    stage.replaceChildren(form);
    input.focus();
  };
  askEmail();
  return el("div", { class: "sh-ways" }, stage, alert, el("p", { class: "sh-or" }, words.or), member);
}

/** An invitation's link: opened by the person's own press, never by a program that reads links ahead of them. */
export function inviteCard(config: AppShellConfig, post: Post, token: string, entered: () => void): HTMLElement {
  const { words } = config;
  const alert = el("p", { class: "sh-error", role: "alert", hidden: true });
  const open = el("button", { class: "sh-btn sh-btn--main sh-btn--wide", type: "button" }, words.inviteOpen);
  open.addEventListener("click", () => {
    open.disabled = true;
    alert.hidden = true;
    void post("auth/invite/redeem", { token }).then((answer) => {
      if (answer.ok) return entered();
      open.disabled = false;
      alert.textContent = words.errors[answer.code] ?? words.errors.generic ?? "";
      alert.hidden = false;
    });
  });
  return el("div", { class: "sh-ways" }, open, alert);
}
