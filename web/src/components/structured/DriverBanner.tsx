/** Who drives an API session (#2397): HQ (from one of its conversations), you, a mission, or a
 *  room the session is a bot in (#2527). The chip sits in Properties → Session; the bar above the
 *  composer says what typing does and offers Hand back to HQ, and is silent when you simply drive
 *  (its "Ask HQ to take it over" hint sits under the chip instead). Server facts only
 *  (`snapshot.driver`, and the session row's `room` stamp for which room); the words are authored
 *  here. A room on a paired instance (#2597) opens as that host's room. */
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { missionLink } from "../../lib/missionLink";
import { hqConversationPath } from "../../lib/routes";
import type { Session, StructuredDriver } from "../../types/api";
import { isPeerRoomId, roomLink } from "../rooms/roomLink";
import s from "./DriverBanner.module.css";

const short = (t: string, n = 28) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

type RoomStamp = Session["room"];
type T = ReturnType<typeof useT>;

/** "Checkout redesign", or for a room a paired instance hosts, what the stamp says of it. */
const roomName = (room: RoomStamp, t: T) => room?.title || t("structuredRail.driver.aRoom");

export function DriverChip({ driver, room }: { driver?: StructuredDriver; room?: RoomStamp }) {
  const t = useT();
  if (!driver || driver.who === "unknown") return null;
  if (driver.who === "room") {
    const to = roomLink(room?.id);
    const body = (
      <>
        <span className={s.led} aria-hidden="true" />
        {room
          ? t("structuredRail.driver.inRoomNamed", { room: short(roomName(room, t)) })
          : t("structuredRail.driver.inRoom")}
      </>
    );
    return to ? (
      <Link
        to={to}
        className={s.chip}
        data-testid="structured-driver"
        data-who="room"
        title={t("structuredRail.driver.roomTitle", {
          nickname: room?.nickname ?? t("structuredRail.driver.aBot"),
          room: roomName(room, t),
        })}
      >
        {body}
      </Link>
    ) : (
      <span className={s.chip} data-testid="structured-driver" data-who="room">
        {body}
      </span>
    );
  }
  if (driver.who === "hq") {
    const title = driver.conversation?.title || t("structuredRail.driver.anHqConversation");
    const label = t("structuredRail.driver.hq", { title: short(title) });
    const body = (
      <>
        <span className={s.led} aria-hidden="true" />
        {label}
      </>
    );
    return driver.conversation ? (
      <Link
        to={hqConversationPath(driver.conversation.id)}
        className={`${s.chip} ${s.hq}`}
        data-testid="structured-driver"
        data-who="hq"
        title={t("structuredRail.driver.hqTitle", { title })}
      >
        {body}
      </Link>
    ) : (
      <span className={`${s.chip} ${s.hq}`} data-testid="structured-driver" data-who="hq">
        {body}
      </span>
    );
  }
  if (driver.who === "mission") {
    const title = driver.mission?.title || t("structuredRail.driver.aMission");
    return driver.mission?.id ? (
      <Link
        to={missionLink(driver.mission.id)}
        className={`${s.chip} ${s.mission}`}
        data-testid="structured-driver"
        data-who="mission"
        title={t("structuredRail.driver.missionTitle", { title })}
      >
        <span className={s.led} aria-hidden="true" />
        {t("structuredRail.driver.mission", { title: short(title) })}
      </Link>
    ) : (
      <span className={`${s.chip} ${s.mission}`} data-testid="structured-driver" data-who="mission">
        <span className={s.led} aria-hidden="true" />
        {t("structuredRail.driver.mission", { title: short(title) })}
      </span>
    );
  }
  return (
    <span className={s.chip} data-testid="structured-driver" data-who="commander">
      <span className={s.led} aria-hidden="true" />
      {t("structuredRail.driver.you")}
    </span>
  );
}

/** Properties → Session's line under the Driving chip, for a session you drive that HQ never
 *  drove: the hint the bar above the composer used to carry. */
export function DriverHint({ driver }: { driver?: StructuredDriver }) {
  const t = useT();
  if (driver?.who !== "commander" || driver.can_hand_back) return null;
  return (
    <span className={s.hint} data-testid="structured-driver-hint">
      {t("structuredRail.driver.hint")}
    </span>
  );
}

const clock = (ts?: number | null) =>
  ts ? new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";

/** The line above the composer. ``onChanged`` re-reads the snapshot (after a Hand back, and after
 *  a stale one: the 409 means the driver moved, so the view reloads). */
export function DriverBar({
  sessionKey,
  driver,
  room,
  onChanged,
}: {
  sessionKey: string;
  driver?: StructuredDriver;
  /** The session row's room stamp: which room, when `driver.who` is `room`. */
  room?: RoomStamp;
  onChanged: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  if (!driver || driver.who === "unknown") return null;
  // A session you drive and HQ never drove: nothing to say above the composer, since typing just
  // sends. Its "Ask HQ to take it over" hint lives in Properties → Session (DriverHint).
  if (driver.who === "commander" && !driver.can_hand_back && !error) return null;
  const handBack = async () => {
    if (busy || driver.generation == null) return;
    setBusy(true);
    setError(null);
    try {
      await api.handBackDriver(sessionKey, driver.generation);
    } catch (e) {
      const status = (e as { status?: number }).status;
      setError(
        status === 409
          ? keep("structuredRail.bar.changed")
          : keep("structuredRail.bar.notHandedBack", {
              reason: (e as Error).message || keep("structuredRail.bar.refused"),
            }),
      );
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  if (driver.who === "room") {
    const to = roomLink(room?.id);
    return (
      <div className={s.bar} data-testid="structured-driver-bar" data-who="room" role="note">
        <span>
          {room
            ? t("structuredRail.bar.inRoomNamed", { nickname: room.nickname, room: roomName(room, t) })
            : t("structuredRail.bar.inRoom")}{" "}
          {t("structuredRail.bar.turnsFromRoom")}{" "}
          {isPeerRoomId(room?.id) ? (
            <>
              {t("structuredRail.bar.peerHosted")}{" "}
            </>
          ) : null}
          {t("structuredRail.bar.typingNotPosted")}
        </span>
        {to ? (
          <Link to={to} className={s.roomLink} data-testid="structured-room-link">
            {t("structuredRail.bar.openRoom")}
          </Link>
        ) : null}
      </div>
    );
  }
  let text: string;
  if (driver.who === "hq") {
    text = t("structuredRail.bar.hq");
  } else if (driver.who === "mission") {
    text = t("structuredRail.bar.mission");
  } else if (driver.can_hand_back) {
    const at = clock(driver.since);
    text = at ? t("structuredRail.bar.tookOverAt", { time: at }) : t("structuredRail.bar.tookOver");
  } else {
    // Only after a failed Hand back moved the driver here: the error below says what happened.
    text = t("structuredRail.bar.youDrive");
  }
  return (
    <div className={s.bar} data-testid="structured-driver-bar" data-who={driver.who} role="note">
      <span>{text}</span>
      {driver.who === "commander" && driver.can_hand_back ? (
        <button
          type="button"
          className={s.handBack}
          disabled={busy}
          onClick={() => void handBack()}
          data-testid="structured-hand-back"
        >
          {t("structuredRail.bar.handBack")}
        </button>
      ) : null}
      {error ? (
        <span className={s.error} role="status" data-testid="structured-hand-back-error">
          {said(t, error)}
        </span>
      ) : null}
    </div>
  );
}
