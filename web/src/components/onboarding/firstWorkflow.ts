/** First-run setup's workflow step (#2624): what it needs to know without React. */
import type { WorkflowDefinition, WorkflowNeed } from "../../types/workflows";

/** Longest folder name offered, in characters: four bytes each at most, well inside a file
 *  name's 255. */
const FOLDER_MAX = 48;

/** The folder first-run setup offers to make under the home directory, named for the product
 *  (`product`, the brand's name, so the stock one is `~/BattleLab`). The name is operator text, so
 *  it is made one plain path segment: anything but letters, digits, spaces, `.`, `_` and `-` (a
 *  separator, NUL, a control character, an emoji) becomes `-`; no leading dot or dash (so never
 *  `.`, `..` or a hidden folder), no trailing dot or space, at most {@link FOLDER_MAX} characters.
 *  With no letter or digit left it is "Projects", a name that is no product's. The server refuses
 *  a link in its place (`fsbrowse.make_dir`), and the offer only shows while no projects folder
 *  is configured, so a later rename or edition switch never moves an install's folders. */
export function defaultProjectsFolder(product: string): string {
  const plain = product
    .normalize("NFC")
    .replace(/[^\p{L}\p{N} ._-]+/gu, "-")
    .replace(/ {2,}/g, " ")
    .replace(/-{2,}/g, "-")
    .replace(/^[ .-]+/, "");
  const name = Array.from(plain).slice(0, FOLDER_MAX).join("").replace(/[ .-]+$/, "");
  return /[\p{L}\p{N}]/u.test(name) ? name : "Projects";
}

/** Every distinct missing thing across the definitions, in the order first seen. */
export function allNeeds(definitions: WorkflowDefinition[]): WorkflowNeed[] {
  const seen = new Map<string, WorkflowNeed>();
  for (const d of definitions) for (const n of d.needs ?? []) if (!seen.has(n.code)) seen.set(n.code, n);
  return [...seen.values()];
}
