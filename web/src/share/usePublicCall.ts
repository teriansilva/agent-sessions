import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { browserCallAudio } from "../components/call/callAudio";
import { CallClient, IDLE, type CallEnd } from "../components/call/callClient";
import { PUBLIC_CALL_SOCKET, publicApi } from "./publicApi";
import { t as tr } from "../lib/i18n/translate";

/** A link's call (#2518 P3): the visitor speaks to the shared session, and hears its replies.
 *
 *  The same call client and audio as the operator's calls, pointed at the link's routes: admitted
 *  by `POST /api/public/calls`, joined at `/api/public/voice` with the share's CSRF token and the
 *  call's id in the first message. Nothing here reaches HQ, another session, or a decision. */
export function usePublicCall(csrf: string, onConnectedOrEnded?: () => void) {
  const [client, setClient] = useState<CallClient | null>(null);
  const snap = useSyncExternalStore(
    useCallback((fn: () => void) => client?.subscribe(fn) ?? (() => undefined), [client]),
    () => client?.snapshot ?? IDLE,
  );
  const notify = useRef(onConnectedOrEnded);
  useEffect(() => {
    notify.current = onConnectedOrEnded;
  });
  useEffect(() => {
    if (!client) return;
    let last = client.snapshot.phase;
    return client.subscribe(() => {
      const phase = client.snapshot.phase;
      if (phase !== last && (phase === "connected" || phase === "ended")) notify.current?.();
      last = phase;
    });
  }, [client]);
  // Leaving the page ends the call: nothing keeps talking in the background.
  useEffect(() => () => client?.end(), [client]);

  const start = useCallback(() => {
    if (client?.active) return;
    const c = new CallClient({
      audio: browserCallAudio,
      admit: async () => {
        const made = await publicApi.startCall(csrf);
        return { id: made.id, conversation_id: "" };
      },
      hangUp: (id) => publicApi.endCall(csrf, id),
      openSocket: (url) => new WebSocket(url),
      socket: (callId, token) => ({ path: PUBLIC_CALL_SOCKET, hello: { t: "hello", call: callId, csrf: token } }),
      csrf: () => csrf,
    });
    setClient(c);
    void c.start({ contact: null });
  }, [client, csrf]);

  return {
    snap,
    start,
    end: () => client?.end(),
    setMuted: (on: boolean) => client?.setMuted(on),
    dismiss: () => {
      client?.reset();
      setClient(null);
    },
  };
}

export type PublicCallHandle = ReturnType<typeof usePublicCall>;

/** What a call that ended says, for a visitor. */
export function publicEndedText(end: CallEnd): string {
  switch (end.reason) {
    case "hung_up":
      return tr("publicPage.call.end.hungUp");
    case "max_duration":
      return tr("shareViewer.call.end.maxDuration");
    case "budget_spent":
      return tr("shareViewer.call.end.budgetSpent");
    case "link_ended":
      return tr("shareViewer.call.end.linkEnded");
    case "calls_off":
      return tr("shareViewer.call.end.callsOff");
    case "not_connected":
      return tr("shareViewer.call.end.notConnected");
    case "tts_failed":
    case "stt_failed":
    case "worker_failed":
      return tr("shareViewer.call.end.voiceFailed");
    case "mic_denied":
      return tr("shareViewer.call.end.micDenied");
    case "mic_failed":
      return tr("publicPage.call.end.micFailed");
    case "home_free":
      return tr("shareViewer.call.end.homeFree");
    case "refused":
    case "unavailable":
      return end.detail
        ? tr("shareViewer.call.end.refusedBecause", { detail: end.detail })
        : tr("shareViewer.call.end.refused");
    default:
      return tr("publicPage.call.end.dropped");
  }
}
