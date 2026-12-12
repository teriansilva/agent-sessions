/** Where a session's room stamp (`rooms.bot_rooms()`, #2527) leads. A room hosted here has its
 *  32-hex id; a room a paired instance hosts, where this operator's own bot sits (#2597), is
 *  named `peer/<peer_id>/<room_id>` and opens as that host's room under Rooms. Anything else
 *  leads nowhere: the stamp is then shown without a link. */
import { ROOM_ID_RE, peerRoomPath, roomPath } from "../../lib/routes";

const PEER_ID_RE = /^[0-9a-f]{32}$/;

export function roomLink(id: string | null | undefined): string | null {
  if (!id) return null;
  if (ROOM_ID_RE.test(id)) return roomPath(id);
  const parts = id.split("/");
  const [kind, peer, room] = parts;
  if (parts.length === 3 && kind === "peer" && PEER_ID_RE.test(peer) && ROOM_ID_RE.test(room))
    return peerRoomPath(peer, room);
  return null;
}

/** Whether the room is hosted by a paired instance (the bot still runs here). */
export const isPeerRoomId = (id: string | null | undefined): boolean =>
  !!id && id.startsWith("peer/");
