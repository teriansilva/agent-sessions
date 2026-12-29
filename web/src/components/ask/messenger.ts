/** The messengers the Commander can write to HQ from (#2739): a question's `via` and a
 *  conversation's `channel`, and the name HQ shows for each. Anything else is not one. */
export const MESSENGER = { telegram: "Telegram", matrix: "Matrix" } as const;

export type Messenger = keyof typeof MESSENGER;

export function messengerOf(v: unknown): Messenger | null {
  return v === "telegram" || v === "matrix" ? v : null;
}
