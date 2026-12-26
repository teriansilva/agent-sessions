/** The `@partial` the caret is in, or null (the operator's room box reads mentions the same way:
 *  `components/rooms/roomModel.mentionAt`). A copy, not an import: the public viewer bundle reaches
 *  no operator module (`shareBundle.test.ts`). `start` is the index of the `@`. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[^\p{L}\p{N}_@])@([A-Za-z0-9_-]*)$/u.exec(before);
  if (!m) return null;
  return { start: before.length - m[2].length - 1, query: m[2].toLowerCase() };
}
