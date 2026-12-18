import { createContext, useContext } from "react";

/** Repeated surfaces only subscribe to this one bit, including outside a signed-in workspace. */
export const SimpleModeContext = createContext(false);
export const useSimpleMode = () => useContext(SimpleModeContext);

/** Leave the size of the controls inside each surface alone. */
export const SIMPLE_LAYOUT = { cardRadius: 12, fieldRadius: 16, inset: 12 } as const;
