/** A message kept in state (#2614): an outcome, a notice or an error the UI shows later.
 *
 *  Kept as the catalog id and its values, never as the translated string, and rendered with the
 *  `t` of the component that shows it, so it reads in the language active when it is SHOWN: a
 *  notice stored in English stays English after a language switch otherwise, for as long as the
 *  component stays mounted. Text someone else wrote (a server's reason, an agent's words) is a
 *  plain string and is shown as it came.
 *
 *  A value may itself be a message: `keep(id, { reason: keep(otherId) })`. */
export type Said = string | { readonly id: string; readonly values?: Readonly<Record<string, unknown>> };

export type Translate = (id: string, values?: Record<string, unknown>) => string;

/** A catalog message to keep, rendered later by {@link said}. */
export const keep = (id: string, values?: Record<string, unknown>): Said => ({ id, values });

function isMessage(v: unknown): v is { id: string; values?: Record<string, unknown> } {
  return typeof v === "object" && v !== null && typeof (v as { id?: unknown }).id === "string";
}

/** The text of a kept message in the current language; "" for nothing. */
export function said(t: Translate, m: Said | null | undefined): string {
  if (m == null) return "";
  if (typeof m === "string") return m;
  if (!m.values) return t(m.id);
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m.values)) values[k] = isMessage(v) ? said(t, v) : v;
  return t(m.id, values);
}
