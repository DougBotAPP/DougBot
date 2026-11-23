import type { Hosting } from "@dougbot/ui/sky/team";

/**
 * "Onde fica o seu workspace?" on the phone, the pure part: what the sheet's one button does with the option chosen,
 * on the server the phone is on now. The Cloud there already: nothing to change. One's own server: its address
 * screen (which also scans the QR code a team's computer shows).
 */
export const whereAction = (pick: Hosting, onCloud: boolean): "close" | "cloud" | "address" =>
  pick === "own" ? "address" : onCloud ? "close" : "cloud";

/**
 * Where Entrar opens: the computer's QR code, which carries the right server and the account, so an e-mail typed on
 * a phone pointed at the wrong server ("no account yet, sign-up is closed") can't happen. The e-mail first when
 * something already says it is the way: creating an account, an e-mail that came along (an invitation's "Já tem
 * conta?"), an invitation waiting, or `via=email` (a code was just read, or its sign-in was refused).
 */
export function firstSignInStep(opened: {
  start: "in" | "up";
  email?: string;
  invitation: boolean;
  viaEmail: boolean;
}): "qr" | "email" {
  if (opened.start === "up" || opened.invitation || opened.viaEmail) return "email";
  return opened.email ? "email" : "qr";
}
