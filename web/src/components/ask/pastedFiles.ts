/** Which files a paste into HQ's composer shares (copy-and-paste of a screenshot, an image, or a
 *  file copied in the file manager). Returns `[]` when the paste is text and must stay text.
 *
 *  The one ambiguity is a rich document: Word, Excel, LibreOffice and Google Sheets put the copied
 *  cells/paragraphs on the clipboard as `text/plain` + `text/html` AND a rendered picture of them.
 *  The operator copied words, so text wins: when the clipboard carries non-empty plain text and
 *  HTML and every file on it is an image, nothing is shared. A file copied in a file manager
 *  carries no HTML, and a non-image file is never a rendering, so both are always shared.
 */
export function pastedFiles(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const files = Array.from(dt.files ?? []);
  if (!files.length) return [];
  const types = Array.from(dt.types ?? []);
  const richDocument =
    types.includes("text/html") &&
    dt.getData("text/plain").trim() !== "" &&
    files.every((f) => f.type.startsWith("image/"));
  return richDocument ? [] : files;
}
