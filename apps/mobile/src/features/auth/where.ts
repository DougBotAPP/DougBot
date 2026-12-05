/**
 * Where Entrar opens: "Onde fica o seu DougBot?" the first time (one's own server, or the sign-in of who has an
 * account on DougBot's), then the computer's QR code, which carries the right server and the account, so an e-mail typed on
 * a phone pointed at the wrong server ("no account yet, sign-up is closed") can't happen. The e-mail first when
 * something already says it is the way: creating an account, an e-mail that came along (an invitation's "Já tem
 * conta?"), an invitation waiting, or `via=email` (a code was just read, or its sign-in was refused).
 */
export function firstSignInStep(opened: {
  start: "in" | "up";
  email?: string;
  invitation: boolean;
  viaEmail: boolean;
  /** Where the person's DougBot is was said before (or shown by use): "Onde fica o seu DougBot?" is asked once. */
  chosen?: boolean;
}): "where" | "qr" | "email" {
  if (opened.start === "up" || opened.invitation || opened.viaEmail) return "email";
  if (opened.email) return "email";
  return opened.chosen === false ? "where" : "qr";
}
