/** Invite a peer (#2594, mockup boards 2 and 7): invite one paired instance into a room hosted
 *  here. Its operator reads the room from now on (or from the first message, when the earlier
 *  ones are shared too), writes in it, and can address the bots that answer everyone. Only
 *  trusted instances from Settings → Peers are offered. A refusal shows the server's own words
 *  and keeps the dialog open.
 *
 *  Their bots (#2597, mockup board 5): how many of their own bots they may bring (None by
 *  default). Those run on their BattleLab, not here; it is changed later in their ⋯ menu. An
 *  older server that offers no choices gets no `bots` field. */
import { useEffect, useId, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { TriangleAlert } from "lucide-react";

import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { nowSeconds } from "../../lib/shareFormat";
import { settingsPath } from "../../routes/settingsTabs";
import type { Room, RoomMember, RoomPeerCandidates } from "../../types/rooms";
import { ArtifactDialog } from "../artifacts/ArtifactDialog";
import { dayLabel } from "../artifacts/remoteRepoModel";
import { bots } from "./roomModel";
import styles from "../artifacts/artifacts.module.css";

/** A failure's words: the server's (or the browser's) as they came, else our own. */
const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error ? e.message : keep("peerRooms.common.requestFailed");

const DAY = 86400;

export function InvitePeerDialog({
  room,
  onClose,
  onInvited,
  returnFocusTo,
}: {
  room: Room;
  onClose: () => void;
  onInvited: (member: RoomMember) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const brand = useBrand();
  const peerId = useId();
  const untilId = useId();
  const botsId = useId();
  const historyId = useId();
  const [offer, setOffer] = useState<RoomPeerCandidates | null>(null);
  const [loadError, setLoadError] = useState<Said>("");
  const [peer, setPeer] = useState("");
  const [until, setUntil] = useState<number | null>(null);
  const [history, setHistory] = useState(false);
  const [theirBots, setTheirBots] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [openedAt] = useState(nowSeconds);

  useEffect(() => {
    let live = true;
    api.roomPeers(room.id).then(
      (next) => {
        if (!live) return;
        setOffer(next);
        const first = next.peers.find((p) => !p.in_room);
        if (first) setPeer((cur) => cur || first.peer_id);
      },
      (e: unknown) => live && setLoadError(message(e)),
    );
    return () => {
      live = false;
    };
  }, [room.id]);

  const seconds = until ?? offer?.default_expires_in ?? 30 * DAY;
  const chosen = offer?.peers.find((p) => p.peer_id === peer);
  const everyone = useMemo(() => bots(room).filter((b) => b.answers_to === "everyone"), [room]);
  const onlyMe = useMemo(() => bots(room).filter((b) => b.answers_to === "only_me"), [room]);
  const none = offer !== null && offer.peers.length === 0;

  const invite = async () => {
    if (!peer || busy) return;
    setBusy(true);
    setError("");
    try {
      onInvited(
        await api.inviteRoomPeer(room.id, {
          peer_id: peer,
          expires_in: seconds,
          history,
          ...(theirBots > 0 ? { bots: theirBots } : {}),
        }),
      );
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  const nicks = (list: RoomMember[]) => list.map((b) => b.nickname).join(", ");
  return (
    <ArtifactDialog
      tag={t("peerRooms.common.roomTag")}
      value={room.title}
      title={t("peerRooms.invite.title", { title: room.title })}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="room-invite-dialog"
      actions={
        none ? (
          <>
            <button type="button" className={styles.ghost} onClick={onClose}>
              {t("peerRooms.invite.close")}
            </button>
            <Link className={styles.primary} to={settingsPath("peers")}>
              {t("peerRooms.invite.openPeers")}
            </Link>
          </>
        ) : (
          <>
            <button type="button" className={styles.ghost} onClick={onClose}>
              {t("peerRooms.invite.cancel")}
            </button>
            <button
              type="button"
              className={styles.primary}
              disabled={!peer || busy || !!chosen?.in_room}
              onClick={() => void invite()}
              data-testid="room-invite-submit"
            >
              {busy ? t("peerRooms.invite.inviting") : t("peerRooms.invite.invite")}
            </button>
          </>
        )
      }
    >
      <div className={styles.repoForm}>
        {offer === null && !loadError ? (
          <p className={styles.note}>{t("peerRooms.invite.reading")}</p>
        ) : none ? (
          <p className={styles.note} data-testid="room-invite-no-peers">
            {t("peerRooms.invite.noPeers", { product: brand.name })}
          </p>
        ) : offer ? (
          <>
            <label className={styles.fieldLbl} htmlFor={peerId}>
              {t("peerRooms.invite.instance")}
            </label>
            <select
              id={peerId}
              className={`nj-field ${styles.select} ${styles.optInput}`}
              value={peer}
              onChange={(e) => setPeer(e.target.value)}
            >
              {!peer && <option value="">{t("peerRooms.invite.choose")}</option>}
              {offer.peers.map((p) => (
                <option key={p.peer_id} value={p.peer_id} disabled={p.in_room}>
                  {p.in_room ? t("peerRooms.invite.inRoom", { name: p.name }) : p.name}
                </option>
              ))}
            </select>
            <p className={styles.note}>
              {chosen
                ? t("peerRooms.invite.onlyPairedNamed", { name: chosen.name })
                : t("peerRooms.invite.onlyPaired")}
            </p>

            <span className={styles.optLbl} id={untilId}>
              {t("peerRooms.invite.until")}
            </span>
            <div className={styles.presets} role="group" aria-labelledby={untilId}>
              {offer.expires_in_choices.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={styles.preset}
                  aria-pressed={seconds === s}
                  onClick={() => setUntil(s)}
                >
                  {t("peerRooms.invite.days", { count: Math.round(s / DAY), n: String(Math.round(s / DAY)) })}
                </button>
              ))}
            </div>
            <p className={styles.note} data-testid="room-invite-ends">
              {t("peerRooms.invite.ends", { when: dayLabel(openedAt + seconds) })}
            </p>

            {!!offer.bots_choices?.length && (
              <>
                <span className={styles.optLbl} id={botsId}>
                  {t("peerRooms.invite.theirBots")}
                </span>
                <div
                  className={styles.presets}
                  role="group"
                  aria-labelledby={botsId}
                  data-testid="room-invite-bots"
                >
                  {offer.bots_choices.map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={styles.preset}
                      aria-pressed={theirBots === n}
                      onClick={() => setTheirBots(n)}
                    >
                      {n === 0 ? t("peerRooms.invite.none") : t("peerRooms.invite.upTo", { n: String(n) })}
                    </button>
                  ))}
                </div>
                <p className={styles.note}>
                  {t("peerRooms.invite.theirBotsNote", { product: brand.name })}
                </p>
              </>
            )}

            {offer.earlier_messages > 0 && (
              <>
                {/* #2605: a choice of two like Until and Their bots, under its own label — not a
                 * lone checkbox that read as part of the bots' note above it. */}
                <span className={styles.optLbl} id={historyId}>
                  {t("peerRooms.common.earlierMessages")}
                </span>
                <div
                  className={styles.presets}
                  role="group"
                  aria-labelledby={historyId}
                  data-testid="room-invite-history"
                >
                  <button
                    type="button"
                    className={styles.preset}
                    aria-pressed={!history}
                    onClick={() => setHistory(false)}
                  >
                    {t("peerRooms.common.fromNowOn")}
                  </button>
                  <button
                    type="button"
                    className={styles.preset}
                    aria-pressed={history}
                    onClick={() => setHistory(true)}
                    data-testid="room-invite-history-all"
                  >
                    {t("peerRooms.common.shareEarlier", {
                      count: offer.earlier_messages,
                      n: String(offer.earlier_messages),
                    })}
                  </button>
                </div>
                <p className={styles.note}>
                  {history
                    ? t("peerRooms.invite.historyAll")
                    : t("peerRooms.invite.historyNow")}
                </p>
              </>
            )}

            <div className={styles.warn} data-testid="room-invite-warning">
              <TriangleAlert size={16} aria-hidden="true" />
              <p>
                <b>{t("peerRooms.invite.warning")}</b>{" "}
                {everyone.length > 0
                  ? t("peerRooms.invite.everyone", { names: nicks(everyone) })
                  : t("peerRooms.invite.noEveryone")}{" "}
                {onlyMe.length > 0 ? (
                  <>
                    {t("peerRooms.invite.onlyMe", { names: nicks(onlyMe) })}{" "}
                  </>
                ) : (
                  ""
                )}
                {t("peerRooms.invite.files")}
                {theirBots > 0 && room.guardrails ? (
                  <>
                    {" "}
                    {t("peerRooms.invite.guardrails")}
                  </>
                ) : (
                  ""
                )}
              </p>
            </div>
          </>
        ) : null}
        {(loadError || error) && (
          <p className={styles.error} role="alert">
            {said(t, loadError || error)}
          </p>
        )}
      </div>
    </ArtifactDialog>
  );
}
