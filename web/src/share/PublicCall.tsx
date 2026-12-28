import { Mic, MicOff, Phone, PhoneOff } from "lucide-react";
import type { CallSnapshot } from "../components/call/callClient";
import type { PublicSnapshot } from "./publicApi";
import styles from "./ShareViewer.module.css";
import { publicEndedText, type PublicCallHandle } from "./usePublicCall";
import { useViewerT } from "../lib/i18n/useViewerT";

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
  const t = useViewerT();
  const live = call.snap.phase === "starting" || call.snap.phase === "dialing" || call.snap.phase === "connected";
  const why =
    offer.state === "busy" && !live
      ? t("shareViewer.call.busy")
      : offer.state === "spent"
        ? t("shareViewer.call.spent")
        : live
          ? t("shareViewer.call.onCall")
          : t("shareViewer.call.callAgent");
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
      <span className={styles.alwaysLabel}>{offer.state === "spent" ? t("shareViewer.call.usedUp") : live ? t("shareViewer.call.onCall") : t("shareViewer.call.call")}</span>
    </button>
  );
}

function statusLine(snap: CallSnapshot, t: (id: string) => string): string {
  if (snap.phase === "starting" || snap.phase === "dialing") return t("shareViewer.call.calling");
  if (snap.serverState === "thinking") return t("shareViewer.call.working");
  if (snap.hqSpeaking) return t("shareViewer.call.speaking");
  return t("shareViewer.call.listening");
}

/** The call bar above the composer, while a call runs or just ended. */
export function PublicCallBar({ call }: { call: PublicCallHandle }) {
  const t = useViewerT();
  const { snap } = call;
  if (snap.phase === "idle") return null;
  const last = snap.captions[snap.captions.length - 1];
  if (snap.phase === "ended" && snap.ended) {
    return (
      <section className={styles.callBar} data-testid="share-call-bar" data-phase="ended" aria-live="polite">
        <span className={styles.callStatus}>{publicEndedText(snap.ended)}</span>
        <button type="button" className={styles.ghost} onClick={call.dismiss}>
          {t("shareViewer.call.close")}
        </button>
      </section>
    );
  }
  return (
    <section className={styles.callBar} data-testid="share-call-bar" data-phase={snap.phase} aria-label={t("shareViewer.call.call")}>
      <span className="hud-led up" aria-hidden="true" />
      <div className={styles.callMain}>
        <span className={styles.callStatus} aria-live="polite">
          {statusLine(snap, t)}
        </span>
        {last && (
          <span className={styles.callCaption} data-testid="share-call-caption">
            {last.who === "you" ? `${t("shareViewer.call.you")} ` : ""}
            {last.text}
          </span>
        )}
      </div>
      <button
        type="button"
        className={styles.iconBtn}
        aria-pressed={snap.muted}
        aria-label={snap.muted ? t("shareViewer.call.unmute") : t("shareViewer.call.mute")}
        title={snap.muted ? t("shareViewer.call.unmute") : t("shareViewer.call.mute")}
        disabled={snap.phase !== "connected"}
        onClick={() => call.setMuted(!snap.muted)}
      >
        {snap.muted ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
      </button>
      <button type="button" className={styles.hangUp} onClick={call.end} data-testid="share-call-end">
        <PhoneOff size={16} aria-hidden="true" />
        <span>{t("shareViewer.call.hangUp")}</span>
      </button>
    </section>
  );
}
