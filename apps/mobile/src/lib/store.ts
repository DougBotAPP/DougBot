import { Platform } from "react-native";
import { addsCredits, canSelfUpdateApk, saysWhereToPay, signUpInApp, storeOf, webPathOpens } from "./store-rules";

/**
 * Where this build is sold (`storeOf`): the Google Play build is made with `EXPO_PUBLIC_STORE=play` (eas.json's
 * `production` profile for Android), inlined at build time; the APK handed out by hand is made without it.
 */
const STORE = storeOf(Platform.OS, process.env.EXPO_PUBLIC_STORE === "play");

/** `store-rules.ts` on this phone. */
export const paysHere = (mayPay: boolean) => saysWhereToPay(mayPay, STORE);
export const signUpHere = (cloud: boolean | undefined, byLink?: boolean) => signUpInApp(Platform.OS, cloud, byLink);
export const webPathOpensHere = (path: string) => webPathOpens(path, STORE);
export const addsCreditsHere = () => addsCredits(STORE);
export const canSelfUpdateApkHere = () => canSelfUpdateApk(STORE);
