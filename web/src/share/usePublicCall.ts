import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { browserCallAudio } from "../components/call/callAudio";
import { CallClient, IDLE, type CallEnd } from "../components/call/callClient";
import { PUBLIC_CALL_SOCKET, publicApi } from "./publicApi";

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
      return "Call ended.";
    case "max_duration":
      return "The call reached its 15-minute limit.";
    case "budget_spent":
      return "This link's call time for today is used up, so the call ended.";
    case "link_ended":
      return "This link stopped taking calls, so the call ended.";
    case "calls_off":
      return "The owner turned calls off for this link, so the call ended.";
    case "not_connected":
      return "The call didn't connect.";
    case "tts_failed":
    case "stt_failed":
    case "worker_failed":
      return "The voice service stopped answering, so the call ended.";
    case "mic_denied":
      return "The microphone is blocked for this page. Allow it in the browser to call.";
    case "mic_failed":
      return "The microphone could not start.";
    case "home_free":
      return "Calls aren't available on this connection.";
    case "refused":
    case "unavailable":
      return end.detail ? `The call couldn't start: ${end.detail}` : "The call couldn't start.";
    default:
      return "The connection dropped.";
  }
}
