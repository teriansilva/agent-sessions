/** The text field being typed in, whose changes are one state of an undo history. */
export function typingIn(): Element | null {
  const el = document.activeElement;
  if (el instanceof HTMLTextAreaElement) return el;
  return el instanceof HTMLInputElement && !["checkbox", "radio"].includes(el.type) ? el : null;
}
