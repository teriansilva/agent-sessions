import { api, ApiError } from "../../lib/api";
import type { TemplatesResponse, TemplateVariablesResponse } from "../../types/api";

/** How often the two reads are asked again when they answered different generations of a
 *  peer's shared templates and variables (#2128 P4b). */
export const TOGETHER_TRIES = 3;
export const SHARED_UPDATING = "A shared template is updating; try again in a moment.";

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
  throw new ApiError(503, SHARED_UPDATING);
}
