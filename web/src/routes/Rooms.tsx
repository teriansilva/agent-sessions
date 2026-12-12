/** Sessions → Rooms (#2527 P1, mockup boards 1 and 2): the rooms hosted on this BattleLab, a
 *  search over their titles and their bots' nicknames, and New room. A room starts with only the
 *  operator in it. Below them, the rooms paired instances invited this one into (#2594, mockup
 *  board 3), read live from their hosts: one that is offline does not open. */
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus } from "lucide-react";

import { ApiError, api } from "../lib/api";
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

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error ? e.message : "The request failed. Try again.";

type Scope = "open" | "archived";

export default function Rooms() {
  const navigate = useNavigate();
  const [list, setList] = useState<RoomList | null>(null);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<Scope>("open");
  const [creating, setCreating] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [remote, setRemote] = useState<RemoteRoomRow[]>([]);
  const [oldPeers, setOldPeers] = useState<string[]>([]);

  // Rooms on paired instances: the list as last refreshed (opening it asks the hosts again in
  // the background). A failed read shows nothing: the hosted rooms don't depend on it.
  useEffect(() => {
    let live = true;
    void api.remoteRooms().then(
      (next) => {
        if (!live) return;
        setRemote(next.rooms);
        setOldPeers((next.unsupported ?? []).map((p) => p.peer_name));
      },
      () => undefined,
    );
    return () => {
      live = false;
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
    const t = window.setTimeout(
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
      window.clearTimeout(t);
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
      New room
    </button>
  );

  return (
    <div className={page.page} data-testid="rooms-page">
      <div className={page.wrap}>
        <div>
          <p className={page.kicker}>
            <span className="nj-notch" aria-hidden="true" />
            Sessions <span aria-hidden="true">//</span> <b>Rooms</b>
          </p>
          <h1 className={page.h1}>Rooms</h1>
        </div>
        <div className={page.headRow}>
          <p className={page.lede}>
            A room is one conversation you share with your bots. It starts with only you in it;
            add a bot and address it with @ and its nickname.
          </p>
          {newButton}
        </div>
        <div className={styles.filters}>
          <label className={styles.search}>
            <span className={styles.srOnly}>Search rooms</span>
            <input
              className={page.optInput}
              type="search"
              value={q}
              placeholder="Search rooms…"
              onChange={(e) => setQ(e.target.value)}
              data-testid="rooms-search"
            />
          </label>
          <Seg
            label="Which rooms"
            value={scope}
            onChange={setScope}
            options={[
              { value: "open", label: "Open" },
              { value: "archived", label: "Archived" },
            ]}
          />
        </div>
        {error && (
          <p className={page.error} role="alert">
            {error}
          </p>
        )}
        {list === null && !error ? (
          <Loader kind="acquire" label="Acquiring rooms" testId="rooms-loading" />
        ) : list && rooms.length === 0 && fromPeers.length === 0 ? (
          <Panel
            faceClassName={page.face}
            tone="quiet"
            rail="none"
            className={page.empty}
            data-testid="rooms-none"
          >
            <Callsign title="Rooms" value={searching ? "no match" : "none yet"} />
            <h3>{searching ? "No room matches" : scope === "archived" ? "Nothing archived" : "No rooms yet"}</h3>
            <p className={page.note}>
              {searching
                ? "Search looks at room titles and bot nicknames."
                : scope === "archived"
                  ? "A room you archive is kept here, read-only, until you delete it."
                  : "Create a room, then add the bots you want to work with. A room also works for notes alone."}
            </p>
            {!searching && scope === "open" && <div className={page.btnRow}>{newButton}</div>}
          </Panel>
        ) : list ? (
          <>
            {rooms.length > 0 && <h2 className={page.sh2}>Hosted on this BattleLab</h2>}
            <ul className={page.repoList} aria-label="Rooms hosted here" hidden={!rooms.length}>
              {rooms.map((r) => (
                <li key={r.id} className={page.repoRow} data-room={r.id}>
                  <Link className={page.repoName} to={roomPath(r.id)}>
                    {r.title}
                  </Link>
                  <span className={page.vis}>{r.archived ? "Archived" : "Host"}</span>
                  <span className={page.repoFacts}>{roomFacts(r)}</span>
                </li>
              ))}
            </ul>
            {fromPeers.length > 0 && (
              <>
                <h2 className={page.sh2}>From paired instances</h2>
                <ul className={page.repoList} aria-label="Rooms on paired instances">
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
                        <span className={page.vis}>Member</span>
                        {offline && <span className={page.vis}>Host offline</span>}
                        <span className={page.repoFacts}>
                          {offline
                            ? `hosted by ${r.peer_name} · last seen ${seenLabel(r.seen_at)} · the room opens when it is back`
                            : `hosted by ${r.peer_name}${r.connected ? " · connected" : ""} · until ${dayLabel(r.expires_at)}`}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            {oldPeers.length > 0 && scope === "open" && (
              <p className={page.note} data-testid="rooms-peers-unsupported">
                {oldPeers.join(", ")} {oldPeers.length === 1 ? "does" : "do"} not support shared
                rooms yet: {oldPeers.length === 1 ? "its" : "their"} BattleLab needs an update
                before it can invite you into a room.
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
