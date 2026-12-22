/** English, as far as this page has loaded it (#2614 L1). A built app ships each English
 *  namespace beside the code that names its messages (`catalogPlugin.ts` puts an import of
 *  `virtual:i18n-en/<namespace>` at the top of every such module), so a screen's English arrives
 *  with the screen's own chunk and has registered before the screen first renders. The app frame's
 *  namespaces (`coreNamespaces.json`) are in the entry. The dev server and Vitest register every
 *  namespace at start.
 *
 *  Free of imports on purpose: the generated namespace modules import it, and so does the
 *  runtime, in either order. */
import type { Messages } from "@lingui/core";

/** Every English message registered so far, by full id (`<namespace>.<key>`). The one object
 *  Lingui holds for English: a namespace that arrives later is merged into it in place. */
export const ENGLISH: Messages = {};

const arrived = new Set<string>();
type Listener = (ns: string, messages: Messages) => void;
let listener: Listener | null = null;

/** A namespace's English is here: merged into {@link ENGLISH} and told to the runtime, once. */
export function registerEnglish(ns: string, catalog: Messages): void {
  if (arrived.has(ns)) return;
  arrived.add(ns);
  const added: Messages = {};
  for (const [key, msg] of Object.entries(catalog)) {
    ENGLISH[`${ns}.${key}`] = msg;
    added[`${ns}.${key}`] = msg;
  }
  listener?.(ns, added);
}

export const englishArrived = (ns: string): boolean => arrived.has(ns);

/** The runtime's hook for namespaces that arrive after it started (one listener). */
export function onEnglishArrival(fn: Listener | null): void {
  listener = fn;
}
