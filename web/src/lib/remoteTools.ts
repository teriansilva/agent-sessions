/** Files, Restore and Always send now on a session another instance shares (#2518 P2).
 *
 *  **Only what the owner offers.** A tool is drawn when the owner's snapshot lists it (`tools`):
 *  an owner on an older build does not know the verbs behind them, and a verb it does not know
 *  counts against the channel. Restore needs no verb and is offered wherever this pane sends.
 *
 *  **What is kept on this device, and under which key.** The last 10 messages sent to this share
 *  (`sentHistory`: 10 entries, 256 KiB) and the Always send now choice, each under a key derived
 *  from a digest of `peer_id/grant_id` (no secret is ever part of a key). Both go when this
 *  instance leaves the share, when the pane sees the share ended, and at sign-out. Typed text
 *  that was never sent is still kept in memory only.
 *
 *  **A file's name stays here.** The owner is told a file's size and its plain extension; the
 *  name shown on the pill and in Restore is this device's. */
import { ApiError, api } from "./api";
import type { RemoteSnapshot, RemoteTurn } from "./federation";
export {
  forgetAllRemoteShares,
  forgetRemoteShare,
  readRemoteAlwaysSendNow,
  remoteSentKey,
  shareDigest,
  writeRemoteAlwaysSendNow,
} from "./remoteToolsStore";

/** The owner's cap on one file from a peer (`federation/uploads.MAX_FILE_BYTES`). */
export const PEER_FILE_MAX = 5 * 1024 * 1024;
/** One request's bytes (`routes/federation.UPLOAD_SLICE_MAX`). */
export const UPLOAD_SLICE = 64 * 1024;
/** Attachments per message: the runtime takes at most four on a turn. */
export const PEER_ATTACHMENTS_MAX = 4;
/** How many lost answers in a row one upload rides out (asking the owner where it stands). */
const LOST_ANSWERS_MAX = 4;

export const offers = (snap: RemoteSnapshot | null, tool: "upload" | "send_now" | "call") =>
  Array.isArray(snap?.tools) && snap.tools.includes(tool);

/** The queued message Always send now would press next on a shared session, or null: the first
 *  queued message only, only when it is THIS share's own (`mine`, what the owner checks), only
 *  while a turn (or a background task) runs to send it into, and only while nothing is on its
 *  way already. A refused selection (`interrupt_failed`) waits for a deliberate click. */
export function remoteAutoSendNowTarget(snap: RemoteSnapshot | null): string | null {
  if (!snap || !offers(snap, "send_now")) return null;
  if (!snap.active_turn && !snap.background) return null;
  const turns = snap.turns.filter((t: RemoteTurn) => t.kind !== "agent");
  const head = turns.find((t) => t.state === "queued");
  if (!head || head.mine !== true || head.delivery) return null;
  const inFlight = turns.some(
    (t) => t.state === "delivering" || (t.state === "queued" && !!t.delivery && t.delivery !== "interrupt_failed"),
  );
  return inFlight ? null : head.turn_id;
}

/** The answer was lost or the owner could not be asked (a gateway timeout, a lost channel, a
 *  dropped connection): where the owner stands is asked again, never guessed. */
const lostAnswer = (e: unknown) =>
  !(e instanceof ApiError) || e.status === 0 || e.status === 502 || e.status === 503 || e.status === 504;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Upload ONE file to the owner: begin (the browser's retry key), slices of `UPLOAD_SLICE` from
 *  wherever the owner says it is, then end. A lost answer is resumed from what a repeated begin
 *  reports. `signal` takes the file back (the owner is told, best effort). Resolves the handle
 *  the next message attaches it by. */
export async function uploadRemoteFile(
  peerId: string,
  grantId: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<{ handle: string; size: number }> {
  const clientKey = crypto.randomUUID();
  const begin = () =>
    api.federationRemoteUploadBegin(peerId, grantId, { client_key: clientKey, name: file.name, size: file.size });
  let uploadId: string | null = null;
  const aborted = async () => {
    if (uploadId) await api.federationRemoteUploadCancel(peerId, grantId, uploadId).catch(() => undefined);
    throw new DOMException("cancelled", "AbortError");
  };
  let lost = 0;
  const retrying = async <T>(call: () => Promise<T>): Promise<T | null> => {
    try {
      const out = await call();
      lost = 0;
      return out;
    } catch (e) {
      if (!lostAnswer(e) || ++lost > LOST_ANSWERS_MAX) throw e;
      await pause(1_000 * lost);
      return null;
    }
  };
  let begun = null;
  while (!begun) {
    if (signal.aborted) return aborted();
    begun = await retrying(begin);
  }
  uploadId = begun.upload_id;
  let received = begun.received;
  while (received < file.size) {
    if (signal.aborted) return aborted();
    onProgress(received / file.size);
    const at = received;
    const answer = await retrying(() =>
      api.federationRemoteUploadSlice(peerId, grantId, uploadId!, at, file.slice(at, at + UPLOAD_SLICE)),
    );
    if (answer) received = answer.received;
    else {
      // Where does the owner stand? The same key answers the same upload and its count.
      const again = await retrying(begin);
      if (again) received = again.received;
    }
  }
  onProgress(1);
  for (;;) {
    if (signal.aborted) return aborted();
    const done = await retrying(() => api.federationRemoteUploadEnd(peerId, grantId, uploadId!));
    if (done) return done;
  }
}
