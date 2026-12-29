/** `t` and the white-label neutral wording (#2551 W4), apart from the catalogs (#2614). A module
 *  that names messages but is also imported outside Vite (an e2e spec reading app data, where
 *  `import.meta.glob` does not exist) takes `t` from here; `runtime.ts` loads the catalogs into
 *  the same Lingui instance and re-exports all of this. */
import { i18n, type Messages } from "@lingui/core";

export const NEUTRAL_SUFFIX = "_neutral";

let neutral = false;

/** The white-label neutral wording style (#2551 W4). Re-renders every translated string. */
export function setNeutralWording(on: boolean): void {
  if (neutral === on) return;
  neutral = on;
  i18n.activate(i18n.locale);
}

/** Told of every message id the UI asks for (`runtime.ts`: a namespace loads on its first use). */
let onUse: ((id: string) => void) | null = null;

export function setUseListener(fn: ((id: string) => void) | null): void {
  onUse = fn;
}

export function pickId(id: string, messages: Messages = i18n.messages, on: boolean = neutral): string {
  onUse?.(id);
  const alt = id + NEUTRAL_SUFFIX;
  return on && Object.prototype.hasOwnProperty.call(messages, alt) ? alt : id;
}

/** A message in the active language. Outside React, or in code that re-reads on change itself;
 *  components use `useT()` so they re-render when the language changes. */
export function t(id: string, values?: Record<string, unknown>): string {
  return i18n._(pickId(id), values);
}

/** A message for a module e2e specs import outside the app (`routes/settingsTabs.ts`, the theme
 *  presets): with a language active it is `t(id)`; with none, Lingui would throw, so the answer is
 *  the text of `english`, the module's own namespace catalog imported as JSON, and a spec
 *  compares against the words the app shows. */
export function tOr(english: Record<string, unknown>, id: string): string {
  if (i18n.locale) return t(id);
  const source = english[id.slice(id.indexOf(".") + 1)];
  // Under Vite the catalog arrives compiled (`catalogPlugin.ts`): a plain label is `["text"]`.
  if (Array.isArray(source)) return source.join("");
  return typeof source === "string" ? source : id;
}
