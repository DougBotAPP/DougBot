import type { SignInProvider } from "@dougbot/client";

const ORDER: SignInProvider[] = ["apple", "google", "github"];

/**
 * The providers this phone offers to sign in with: the ones the server has configured, or only `only` (the ones an
 * account is linked to). The same on iOS: a person whose account signs in with Google had no way back in on the
 * iPhone. The App Store wants Sign in with Apple beside any other provider's sign-in (its guideline 4.8), so a store
 * build needs the server's Apple sign-in on as well; TestFlight builds take Google as it is.
 */
export function socialProvidersOn(
  on: Partial<Record<SignInProvider, boolean>> | undefined,
  _os: string,
  only?: SignInProvider[],
): SignInProvider[] {
  if (!on) return [];
  return ORDER.filter((p) => on[p] === true && (!only || only.includes(p)));
}
