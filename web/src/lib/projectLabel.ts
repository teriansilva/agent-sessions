/** The synthetic "Default" project (#445) in the language the UI reads (#2614 L2). The server
 *  names it `projects.DEFAULT_PROJECT_NAME` ("Default") in the session facets; the SPA shows that
 *  name by its id instead, so it follows the active language. Any other project keeps the name
 *  the operator gave it. */
import { t } from "./i18n/runtime";
import { DEFAULT_PROJECT_ID } from "./overviewGraph";

export function projectLabel(id: string | null | undefined, name: string): string {
  return id === DEFAULT_PROJECT_ID ? t("shell.project.default") : name;
}
