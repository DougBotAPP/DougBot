/**
 * What the iPhone app leaves out for the App Store (its guideline 3.1.3(f)): a free app beside a service paid for
 * on the web has no purchase inside, and no call to one outside. So on iOS nobody reads where the plan is paid, a
 * tap never opens the plan's page, and on DougBot's own servers, where a new account starts with a plan to
 * choose, accounts are not made in the app. The same for Doug Wallet's credits: the iPhone app shows the balance
 * alone, with no way to add credits and no call to one. Pure: the platform comes in as `os`.
 */

/** Whether the words say where the plan is paid, to someone who may pay it: never on iOS, where they read as anyone. */
export const saysWhereToPay = (mayPay: boolean, os: string) => mayPay && os !== "ios";

/**
 * Whether an e-mail with no account may make one here. Not on iOS on one of DougBot's own servers; an
 * invitation still does (its workspace has its plan), and so does any other server, which has none.
 */
export const signUpInApp = (os: string, cloud: boolean | undefined) => !(os === "ios" && cloud === true);

/**
 * Whether credits are added from here: Doug Wallet's "Adicionar créditos" and its packs, Mídia's top-up and every "buy
 * credits" button. Never on iOS, where the app shows the balance alone (the owner's rule, 2026-12-05); the website
 * adds them, mobile Safari included. What the credits already there pay for is used on every phone alike.
 */
export const addsCredits = (os: string) => os !== "ios";

/** The plan's page on the website (`/org/<id>/settings/billing`), the one page a tap never opens on iOS. */
export const webPathOpens = (path: string, os: string) =>
  !(os === "ios" && /\/settings\/billing(?:[/?#]|$)/.test(path));
