/** What this device keeps for a session another instance shares (#2518 P2): the messages sent
 *  to it (Sent messages → Restore) and the Always send now choice, each under a key derived from
 *  a digest of `peer_id/grant_id` (no secret is ever part of a key). Storage only: no request is
 *  made here, so sign-out (`api.ts`) can clear it without importing the request layer. */
import { SENT_HISTORY_KEY, clearSent } from "./sentHistory";

const SENT_PREFIX = `${SENT_HISTORY_KEY}:peer:`;
const ALWAYS_PREFIX = "as:always-send-now:v1:peer:";

/** A short stable digest of a share's ids (FNV-1a, 64 bit): a storage key, not a secret. */
export function shareDigest(peerId: string, grantId: string): string {
  let h = 0xcbf29ce484222325n;
  for (const ch of `${peerId}/${grantId}`) {
    h ^= BigInt(ch.codePointAt(0) ?? 0);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

export const remoteSentKey = (peerId: string, grantId: string) => SENT_PREFIX + shareDigest(peerId, grantId);
const alwaysKey = (peerId: string, grantId: string) => ALWAYS_PREFIX + shareDigest(peerId, grantId);

export function readRemoteAlwaysSendNow(peerId: string, grantId: string): boolean {
  try {
    return localStorage.getItem(alwaysKey(peerId, grantId)) === "1";
  } catch {
    return false;
  }
}

export function writeRemoteAlwaysSendNow(peerId: string, grantId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(alwaysKey(peerId, grantId), "1");
    else localStorage.removeItem(alwaysKey(peerId, grantId));
  } catch {
    /* private mode / quota: the choice holds for this page only */
  }
}

/** This share's sent messages and its Always send now choice: gone (left, or ended). */
export function forgetRemoteShare(peerId: string, grantId: string): void {
  clearSent(remoteSentKey(peerId, grantId));
  writeRemoteAlwaysSendNow(peerId, grantId, false);
}

/** Every share's (sign-out: sent text must not outlive the session on a shared device). */
export function forgetAllRemoteShares(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(SENT_PREFIX) || k.startsWith(ALWAYS_PREFIX))) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch {
    /* nothing that should break sign-out */
  }
}
