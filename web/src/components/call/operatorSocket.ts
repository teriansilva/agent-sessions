/** The operator's call socket (#1397): `/ws/voice/{id}`, proved with the session's CSRF token in
 *  the first message. Kept out of `callClient.ts` so the public viewer's bundle, which reuses the
 *  client for a link's call (#2518 P3), names no operator socket path. */
export function operatorSocket(callId: string, csrf: string): { path: string; hello: Record<string, unknown> } {
  return { path: `/ws/voice/${encodeURIComponent(callId)}`, hello: { t: "hello", csrf } };
}
