/** The server words a refusal as a predicate ("is required when …", "is a damaged PNG …"); the
 *  field's label is its subject, so the line under the field reads as a sentence. A message
 *  that already starts a sentence is left as it is. */
export function withSubject(label: string, error: string): string {
  if (!/^[a-z]/.test(error)) return error;
  return `${label.replace(/\s*\(.*\)$/, "")} ${error}`;
}
