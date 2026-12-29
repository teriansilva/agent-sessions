/** The namespaces a non-English language loads at every activation, whatever the screen: the app's
 *  frame (top bar, navigation). Every other namespace loads per screen (`runtime.ts`). Shared with
 *  the build's budget check (`catalogPlugin.ts`), which holds them to the active-catalog budget.
 *  The names are data (`coreNamespaces.json`): one of them is also an agent's id, which the SPA's
 *  engine-literal ratchet keeps out of code. */
import names from "./coreNamespaces.json";

export const CORE_NAMESPACES: readonly string[] = names;
