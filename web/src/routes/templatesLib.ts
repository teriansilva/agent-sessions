import { ApiError } from "../lib/api";
import { relTime } from "../lib/format";
import { t } from "../lib/i18n/runtime";
import { keep, type Said } from "../lib/i18n/said";
import type { Template, TemplateInput, TemplateLimits } from "../types/api";
import { VARIABLE_NAME_RE } from "../lib/variableNames";

/** Non-component helpers for the TEMPLATES gallery + editor (#905), kept out of the route
 *  files so fast refresh keeps working there (the `react-refresh/only-export-components` rule). */

export function errMessage(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** The card's mono meta line: `2 fields · 2 images · used 14× · 2h ago`. Zero parts are
 *  omitted; "never used" is stated rather than shown as 0. */
export function metaLine(tpl: Template): string {
  const parts: string[] = [];
  const count = (n: number) => ({ count: n, n: String(n) });
  if (tpl.fields.length) parts.push(t("templatePicker.lib.fields", count(tpl.fields.length)));
  if (tpl.images.length) parts.push(t("templatePicker.lib.images", count(tpl.images.length)));
  parts.push(
    tpl.used_count
      ? t("templatePicker.lib.used", { n: String(tpl.used_count) })
      : t("templatePicker.lib.neverUsed"),
  );
  if (tpl.last_used_at) parts.push(relTime(tpl.last_used_at));
  return parts.join(" · ");
}

export const FIELD_NAME_RE = VARIABLE_NAME_RE;
export const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Code points, not UTF-16 units: the server caps in Python characters. */
export const cp = (s: string) => [...s].length;

/** Client-side mirror of the server's rules — a courtesy that keeps SAVE honest, not the gate.
 *  The server re-checks everything and its 422 `detail` is what the error line shows. Kept
 *  messages (the editor memoises them): render each with `said(t, …)`. */
export function formProblems(f: TemplateInput, limits: TemplateLimits): Said[] {
  const out: Said[] = [];
  const max = (n: number) => ({ max: String(n) });
  if (!f.name.trim()) out.push(keep("templatePicker.lib.nameRequired"));
  if (cp(f.name) > limits.name_max) out.push(keep("templatePicker.lib.nameTooLong", max(limits.name_max)));
  if (cp(f.description) > limits.description_max) {
    out.push(keep("templatePicker.lib.descriptionTooLong", max(limits.description_max)));
  }
  if (!f.body.trim()) out.push(keep("templatePicker.lib.bodyRequired"));
  if (cp(f.body) > limits.body_max) {
    out.push(keep("templatePicker.lib.bodyTooLong", max(limits.body_max)));
  }
  if (f.tags.length > limits.tags_max) out.push(keep("templatePicker.lib.tooManyTags", max(limits.tags_max)));
  if (f.fields.length > limits.fields_max) {
    out.push(keep("templatePicker.lib.tooManyFields", max(limits.fields_max)));
  }
  const seen = new Set<string>();
  for (const fl of f.fields) {
    if (!FIELD_NAME_RE.test(fl.name)) out.push(keep("templatePicker.lib.fieldNameRule"));
    else if (seen.has(fl.name)) out.push(keep("templatePicker.lib.duplicateField", { name: fl.name }));
    seen.add(fl.name);
    if (cp(fl.label) > limits.label_max) out.push(keep("templatePicker.lib.labelTooLong", max(limits.label_max)));
    if (cp(fl.default) > limits.default_max) {
      out.push(keep("templatePicker.lib.defaultTooLong", max(limits.default_max)));
    }
    if (fl.kind === "secret" && fl.default) {
      out.push(keep("templatePicker.lib.secretDefault", { name: fl.name }));
    }
  }
  if (f.images.length > limits.images_max) {
    out.push(keep("templatePicker.lib.tooManyImages", max(limits.images_max)));
  }
  return out;
}
