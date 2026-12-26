import { api, ApiError } from "../../lib/api";
import { t } from "../../lib/i18n/runtime";
import type { TemplatesResponse, TemplateVariablesResponse } from "../../types/api";

/** How often the two reads are asked again when they answered different generations of a
 *  peer's shared templates and variables (#2128 P4b). */
export const TOGETHER_TRIES = 3;
/** Marks the error {@link loadTogether} throws when the reads kept answering different
 *  generations, so the picker can keep its own message (`templatePicker.picker.sharedUpdating`) and
 *  show it in the language active when shown. A property, not a subclass: a subclass of
 *  `ApiError` would be built when this module loads, which a test's `lib/api` mock can't serve. */
const SHARED_UPDATING = Symbol("sharedUpdating");

/** Whether `e` is the "a shared template is updating" error {@link loadTogether} throws. */
export function isSharedUpdating(e: unknown): boolean {
  return typeof e === "object" && e !== null && SHARED_UPDATING in e;
}

/** The templates and the variables library, from ONE committed state of any peer's shared
 *  items (#2128 P4b). They are two requests, so a shared update can commit between them; each
 *  answer that holds a shared item carries the generation it was read at, and the pair is used
 *  only when those agree (or either holds none). Otherwise both are read again, and after
 *  {@link TOGETHER_TRIES} the picker says a shared item is updating instead of rendering a
 *  template with values its owner never paired with it. A variables library that can't be read
 *  is `null` (the picker still works without it). */
export async function loadTogether(): Promise<
  [TemplatesResponse, TemplateVariablesResponse | null]
> {
  for (let i = 0; i < TOGETHER_TRIES; i++) {
    const [r, vars] = await Promise.all([
      api.templates(),
      api.templateVariables().catch(() => null),
    ]);
    const a = r.library_generation ?? null;
    const b = vars?.library_generation ?? null;
    if (a === null || b === null || a === b) return [r, vars];
  }
  // As the server says it for a read refused at the gate: a transient 503 the picker shows.
  throw Object.assign(new ApiError(503, t("templatePicker.picker.sharedUpdating")), { [SHARED_UPDATING]: true });
}
