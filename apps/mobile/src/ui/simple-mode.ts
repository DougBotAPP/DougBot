import { createContext, useContext } from "react";

/** Repeated surfaces only subscribe to this one bit, including outside a signed-in workspace. */
export const SimpleModeContext = createContext(false);
export const useSimpleMode = () => useContext(SimpleModeContext);

export { SIMPLE_LAYOUT } from "./glass-look";
