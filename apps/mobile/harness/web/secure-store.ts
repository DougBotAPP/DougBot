/**
 * expo-secure-store for the screen harness (harness/README.md): the browser's localStorage, so the app's remembered
 * values (theme, workspace, the session cookie) work on the web. Never in a build (metro.config.js `HARNESS_WEB`).
 */
const store = () => (typeof localStorage === "undefined" ? null : localStorage);

export const AFTER_FIRST_UNLOCK = 0;
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 1;
export const ALWAYS = 2;
export const WHEN_PASSCODE_SET_THIS_DEVICE_ONLY = 3;
export const ALWAYS_THIS_DEVICE_ONLY = 4;
export const WHEN_UNLOCKED = 5;
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 6;

export const isAvailableAsync = async () => true;
export const getItem = (key: string) => store()?.getItem(key) ?? null;
export const setItem = (key: string, value: string) => store()?.setItem(key, value);
export const getItemAsync = async (key: string) => getItem(key);
export const setItemAsync = async (key: string, value: string) => setItem(key, value);
export const deleteItemAsync = async (key: string) => store()?.removeItem(key);
export const canUseBiometricAuthentication = () => false;
