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

import { ApiError, api } from "../../lib/api";
import { nowSeconds } from "../../lib/shareFormat";
import { settingsPath } from "../../routes/settingsTabs";
import type { Room, RoomMember, RoomPeerCandidates } from "../../types/rooms";
import { ArtifactDialog } from "../artifacts/ArtifactDialog";
import { dayLabel } from "../artifacts/remoteRepoModel";
import { bots } from "./roomModel";
import styles from "../artifacts/artifacts.module.css";

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error ? e.message : "The request failed. Try again.";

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
  const peerId = useId();
  const untilId = useId();
  const botsId = useId();
  const historyId = useId();
  const [offer, setOffer] = useState<RoomPeerCandidates | null>(null);
  const [loadError, setLoadError] = useState("");
  const [peer, setPeer] = useState("");
  const [until, setUntil] = useState<number | null>(null);
  const [history, setHistory] = useState(false);
  const [theirBots, setTheirBots] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
      tag="Room"
      value={room.title}
      title={`Invite a paired instance into “${room.title}”`}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="room-invite-dialog"
      actions={
        none ? (
          <>
            <button type="button" className={styles.ghost} onClick={onClose}>
              Close
            </button>
            <Link className={styles.primary} to={settingsPath("peers")}>
              Open Settings → Peers
            </Link>
          </>
        ) : (
          <>
            <button type="button" className={styles.ghost} onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className={styles.primary}
              disabled={!peer || busy || !!chosen?.in_room}
              onClick={() => void invite()}
              data-testid="room-invite-submit"
            >
              {busy ? "Inviting…" : "Invite"}
            </button>
          </>
        )
      }
    >
      <div className={styles.repoForm}>
        {offer === null && !loadError ? (
          <p className={styles.note}>Reading your paired instances…</p>
        ) : none ? (
          <p className={styles.note} data-testid="room-invite-no-peers">
            No paired instances yet. Pair another BattleLab first; then you can invite it here.
          </p>
        ) : offer ? (
          <>
            <label className={styles.fieldLbl} htmlFor={peerId}>
              Instance
            </label>
            <select
              id={peerId}
              className={`nj-field ${styles.select} ${styles.optInput}`}
              value={peer}
              onChange={(e) => setPeer(e.target.value)}
            >
              {!peer && <option value="">Choose an instance</option>}
              {offer.peers.map((p) => (
                <option key={p.peer_id} value={p.peer_id} disabled={p.in_room}>
                  {p.name}
                  {p.in_room ? " (in this room)" : ""}
                </option>
              ))}
            </select>
            <p className={styles.note}>
              Only instances you paired in Settings → Peers.
              {chosen ? ` It shows in the room as “${chosen.name}”, the name you gave it.` : ""}
            </p>

            <span className={styles.optLbl} id={untilId}>
              Until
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
                  {Math.round(s / DAY)} days
                </button>
              ))}
            </div>
            <p className={styles.note} data-testid="room-invite-ends">
              Ends {dayLabel(openedAt + seconds)}. You can end it sooner from the people list.
              They can also leave.
            </p>

            {!!offer.bots_choices?.length && (
              <>
                <span className={styles.optLbl} id={botsId}>
                  Their bots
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
                      {n === 0 ? "None" : `Up to ${n}`}
                    </button>
                  ))}
                </div>
                <p className={styles.note}>
                  Their bots run on their BattleLab, not here. Change it later in their ⋯ menu.
                </p>
              </>
            )}

            {offer.earlier_messages > 0 && (
              <>
                {/* #2605: a choice of two like Until and Their bots, under its own label — not a
                 * lone checkbox that read as part of the bots' note above it. */}
                <span className={styles.optLbl} id={historyId}>
                  Earlier messages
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
                    From now on
                  </button>
                  <button
                    type="button"
                    className={styles.preset}
                    aria-pressed={history}
                    onClick={() => setHistory(true)}
                    data-testid="room-invite-history-all"
                  >
                    {offer.earlier_messages === 1
                      ? "Share the earlier one"
                      : `Share all ${offer.earlier_messages}`}
                  </button>
                </div>
                <p className={styles.note}>
                  {history
                    ? "They read the room from its first message."
                    : "They read the room from the moment they join."}
                </p>
              </>
            )}

            <div className={styles.warn} data-testid="room-invite-warning">
              <TriangleAlert size={16} aria-hidden="true" />
              <p>
                <b>Their operator will read every message in this room and can write in it.</b>{" "}
                {everyone.length > 0
                  ? `Bots set to answer everyone (here: ${nicks(everyone)}) take turns when they address them, in your project folders. `
                  : "No bot here answers everyone yet, so they can't start a bot's turn. "}
                {onlyMe.length > 0 ? `Bots set to only you (${nicks(onlyMe)}) don't. ` : ""}
                Files are shown to them by name only.
                {theirBots > 0 && room.guardrails
                  ? " Bots they bring are given this room's guardrails with every turn, so they can read them."
                  : ""}
              </p>
            </div>
          </>
        ) : null}
        {(loadError || error) && (
          <p className={styles.error} role="alert">
            {loadError || error}
          </p>
        )}
      </div>
    </ArtifactDialog>
  );
}
