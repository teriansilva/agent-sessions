/** Sessions → Rooms (#2527 P1, mockup boards 1 and 2): the rooms hosted on this BattleLab, a
 *  search over their titles and their bots' nicknames, and New room. A room starts with only the
 *  operator in it. Below them, the rooms paired instances invited this one into (#2594, mockup
 *  board 3), read live from their hosts: one that is offline does not open. */
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus } from "lucide-react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { peerRoomPath, roomPath } from "../lib/routes";
import type { RemoteRoomRow, RoomList } from "../types/rooms";
import { Callsign, Panel } from "../components/hud/Panel";
import { Loader } from "../components/hud/Loader";
import { Seg } from "../components/hud/Controls";
import { RoomTitleDialog } from "../components/rooms/RoomDialogs";
import { roomFacts } from "../components/rooms/roomModel";
import { dayLabel, seenLabel } from "../components/artifacts/remoteRepoModel";
import page from "../components/artifacts/artifacts.module.css";
import styles from "../components/rooms/rooms.module.css";

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error ? e.message : keep("rooms.common.requestFailed");

type Scope = "open" | "archived";

/** How often the open list reads which rooms paired instances invited this one into. */
const REMOTE_POLL_MS = 5000;

export default function Rooms() {
  const t = useT();
  const brand = useBrand();
  const navigate = useNavigate();
  const [list, setList] = useState<RoomList | null>(null);
  const [error, setError] = useState<Said>("");
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<Scope>("open");
  const [creating, setCreating] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [remote, setRemote] = useState<RemoteRoomRow[]>([]);
  const [oldPeers, setOldPeers] = useState<string[]>([]);

  // Rooms on paired instances: the list as this instance last heard it. A read asks the hosts again
  // in the background (at most every 10 s each) and answers before they do, and an invitation can
  // arrive at any time, so the list is read again while it is on screen. A failed read changes
  // nothing: the hosted rooms don't depend on it.
  useEffect(() => {
    let live = true;
    let reading = false;
    const read = () => {
      if (document.hidden || reading) return;
      reading = true;
      void api
        .remoteRooms()
        .then(
          (next) => {
            if (!live) return;
            setRemote(next.rooms);
            setOldPeers((next.unsupported ?? []).map((p) => p.peer_name));
          },
          () => undefined,
        )
        .finally(() => {
          reading = false;
        });
    };
    read();
    const timer = window.setInterval(read, REMOTE_POLL_MS);
    document.addEventListener("visibilitychange", read);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, []);
  const needle = q.trim().toLowerCase();
  const fromPeers =
    scope === "open"
      ? remote.filter((r) => !needle || r.title.toLowerCase().includes(needle))
      : [];

  const load = useCallback(
    (query: string, which: Scope) =>
      api.rooms(query, which === "archived").then(
        (next) => {
          setList(next);
          setError("");
        },
        (e: unknown) => setError(message(e)),
      ),
    [],
  );
  useEffect(() => {
    // Typing searches after a short pause; the newest answer for the newest query is what shows.
    let live = true;
    const timer = window.setTimeout(
      () => {
        void api.rooms(q, scope === "archived").then(
          (next) => {
            if (!live) return;
            setList(next);
            setError("");
          },
          (e: unknown) => live && setError(message(e)),
        );
      },
      q ? 200 : 0,
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [q, scope]);

  const rooms = list?.rooms ?? [];
  const searching = q.trim() !== "";
  const newButton = (
    <button
      type="button"
      className={page.primary}
      onClick={(e) => setCreating({ returnTo: e.currentTarget })}
      data-testid="room-new"
    >
      <Plus size={14} aria-hidden="true" />
      {t("rooms.list.newRoom")}
    </button>
  );

  return (
    <div className={page.page} data-testid="rooms-page">
      <div className={page.wrap}>
        <div>
          <p className={page.kicker}>
            <span className="nj-notch" aria-hidden="true" />
            {t("rooms.list.kickerSessions")} <span aria-hidden="true">//</span> <b>{t("rooms.list.rooms")}</b>
          </p>
          <h1 className={page.h1}>{t("rooms.list.rooms")}</h1>
        </div>
        <div className={page.headRow}>
          <p className={page.lede}>{t("rooms.list.lede")}</p>
          {newButton}
        </div>
        <div className={styles.filters}>
          <label className={styles.search}>
            <span className={styles.srOnly}>{t("rooms.list.search")}</span>
            <input
              className={page.optInput}
              type="search"
              value={q}
              placeholder={t("rooms.list.searchPlaceholder")}
              onChange={(e) => setQ(e.target.value)}
              data-testid="rooms-search"
            />
          </label>
          <Seg
            label={t("rooms.list.which")}
            value={scope}
            onChange={setScope}
            options={[
              { value: "open", label: t("rooms.list.open") },
              { value: "archived", label: t("rooms.common.archived") },
            ]}
          />
        </div>
        {error && (
          <p className={page.error} role="alert">
            {said(t, error)}
          </p>
        )}
        {list === null && !error ? (
          <Loader kind="acquire" label={t("rooms.list.loading")} testId="rooms-loading" />
        ) : list && rooms.length === 0 && fromPeers.length === 0 ? (
          <Panel
            faceClassName={page.face}
            tone="quiet"
            rail="none"
            className={page.empty}
            data-testid="rooms-none"
          >
            <Callsign
              title={t("rooms.list.rooms")}
              value={searching ? t("rooms.list.callsignNoMatch") : t("rooms.list.callsignNone")}
            />
            <h3>
              {searching
                ? t("rooms.list.noMatch")
                : scope === "archived"
                  ? t("rooms.list.noneArchived")
                  : t("rooms.list.none")}
            </h3>
            <p className={page.note}>
              {searching
                ? t("rooms.list.noMatchNote")
                : scope === "archived"
                  ? t("rooms.list.noneArchivedNote")
                  : t("rooms.list.noneNote")}
            </p>
            {!searching && scope === "open" && <div className={page.btnRow}>{newButton}</div>}
          </Panel>
        ) : list ? (
          <>
            {rooms.length > 0 && <h2 className={page.sh2}>{t("rooms.list.hostedHere", { product: brand.name })}</h2>}
            <ul className={page.repoList} aria-label={t("rooms.list.hostedAria")} hidden={!rooms.length}>
              {rooms.map((r) => (
                <li key={r.id} className={page.repoRow} data-room={r.id}>
                  <Link className={page.repoName} to={roomPath(r.id)}>
                    {r.title}
                  </Link>
                  <span className={page.vis}>{r.archived ? t("rooms.common.archived") : t("rooms.list.host")}</span>
                  <span className={page.repoFacts}>{roomFacts(r)}</span>
                </li>
              ))}
            </ul>
            {fromPeers.length > 0 && (
              <>
                <h2 className={page.sh2}>{t("rooms.list.fromPeers")}</h2>
                <ul className={page.repoList} aria-label={t("rooms.list.fromPeersAria")}>
                  {fromPeers.map((r) => {
                    const offline = r.connected === false;
                    return (
                      <li
                        key={`${r.peer_id}/${r.room_id}`}
                        className={page.repoRow}
                        data-peer-room={r.room_id}
                      >
                        <Link className={page.repoName} to={peerRoomPath(r.peer_id, r.room_id)}>
                          {r.title}
                        </Link>
                        <span className={page.vis}>{t("rooms.list.member")}</span>
                        {offline && <span className={page.vis}>{t("rooms.list.hostOffline")}</span>}
                        <span className={page.repoFacts}>
                          {offline
                            ? t("rooms.list.peerOffline", { host: r.peer_name, seen: seenLabel(r.seen_at) })
                            : r.connected
                              ? t("rooms.list.peerConnected", { host: r.peer_name, until: dayLabel(r.expires_at) })
                              : t("rooms.list.peerUntil", { host: r.peer_name, until: dayLabel(r.expires_at) })}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            {oldPeers.length > 0 && scope === "open" && (
              <p className={page.note} data-testid="rooms-peers-unsupported">
                {t("rooms.list.peersUnsupported", {
                  count: oldPeers.length,
                  names: oldPeers.join(", "),
                  product: brand.name,
                })}
              </p>
            )}
          </>
        ) : null}
      </div>
      {creating && (
        <RoomTitleDialog
          returnFocusTo={creating.returnTo}
          onClose={() => setCreating(null)}
          onSaved={(room) => {
            setCreating(null);
            void load(q, scope);
            navigate(roomPath(room.id));
          }}
        />
      )}
    </div>
  );
}
