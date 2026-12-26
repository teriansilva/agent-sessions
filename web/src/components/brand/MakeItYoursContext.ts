/** Opens "Make it yours" (#2636) from inside a page: Settings → About → Edition offers it right
 *  after the white-label edition is switched on (#2858). App provides the gate's `replay`; `null`
 *  outside the app shell (a page rendered on its own, a test), where the button isn't shown. */
import { createContext, useContext } from "react";

export const MakeItYoursCtx = createContext<(() => void) | null>(null);

export function useMakeItYours(): (() => void) | null {
  return useContext(MakeItYoursCtx);
}
