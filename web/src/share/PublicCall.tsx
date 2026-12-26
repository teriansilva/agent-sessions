import { Mic, MicOff, Phone, PhoneOff } from "lucide-react";
import type { CallSnapshot } from "../components/call/callClient";
import type { PublicSnapshot } from "./publicApi";
import styles from "./ShareViewer.module.css";
import { publicEndedText, type PublicCallHandle } from "./usePublicCall";

/** The composer's Call button: drawn only when the link offers calls. */
export function PublicCallButton({
  offer,
  call,
  disabled,
}: {
  offer: NonNullable<PublicSnapshot["calls"]>;
  call: PublicCallHandle;
  disabled?: boolean;
}) {
  const live = call.snap.phase === "starting" || call.snap.phase === "dialing" || call.snap.phase === "connected";
  const why =
    offer.state === "busy" && !live
      ? "A call is already in progress on this link"
      : offer.state === "spent"
        ? "This link's call time is used up for now"
        : live
          ? "On a call"
          : "Call the agent";
  return (
    <button
      type="button"
      className={styles.alwaysChip}
      data-testid="share-call"
      data-state={live ? "live" : offer.state}
      aria-pressed={live}
      title={why}
      aria-label={why}
      disabled={disabled || live || offer.state !== "ready"}
      onClick={call.start}
    >
      <Phone size={16} aria-hidden="true" />
      <span className={styles.alwaysLabel}>{offer.state === "spent" ? "Calls used up" : live ? "On a call" : "Call"}</span>
    </button>
  );
}

function statusLine(snap: CallSnapshot): string {
  if (snap.phase === "starting" || snap.phase === "dialing") return "Calling…";
  if (snap.serverState === "thinking") return "The agent is working…";
  if (snap.hqSpeaking) return "The agent is speaking";
  return "Listening";
}

/** The call bar above the composer, while a call runs or just ended. */
export function PublicCallBar({ call }: { call: PublicCallHandle }) {
  const { snap } = call;
  if (snap.phase === "idle") return null;
  const last = snap.captions[snap.captions.length - 1];
  if (snap.phase === "ended" && snap.ended) {
    return (
      <section className={styles.callBar} data-testid="share-call-bar" data-phase="ended" aria-live="polite">
        <span className={styles.callStatus}>{publicEndedText(snap.ended)}</span>
        <button type="button" className={styles.ghost} onClick={call.dismiss}>
          Close
        </button>
      </section>
    );
  }
  return (
    <section className={styles.callBar} data-testid="share-call-bar" data-phase={snap.phase} aria-label="Call">
      <span className="hud-led up" aria-hidden="true" />
      <div className={styles.callMain}>
        <span className={styles.callStatus} aria-live="polite">
          {statusLine(snap)}
        </span>
        {last && (
          <span className={styles.callCaption} data-testid="share-call-caption">
            {last.who === "you" ? "You: " : ""}
            {last.text}
          </span>
        )}
      </div>
      <button
        type="button"
        className={styles.iconBtn}
        aria-pressed={snap.muted}
        aria-label={snap.muted ? "Unmute" : "Mute"}
        title={snap.muted ? "Unmute" : "Mute"}
        disabled={snap.phase !== "connected"}
        onClick={() => call.setMuted(!snap.muted)}
      >
        {snap.muted ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
      </button>
      <button type="button" className={styles.hangUp} onClick={call.end} data-testid="share-call-end">
        <PhoneOff size={16} aria-hidden="true" />
        <span>Hang up</span>
      </button>
    </section>
  );
}
