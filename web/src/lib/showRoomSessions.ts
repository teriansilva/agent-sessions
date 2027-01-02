/** "Show its sessions" in a room: the session list (mounted above the routes) takes the room as its
 *  filter, and the shell opens the list. A window event, because neither is an ancestor the room
 *  page could hand a callback to, and nothing about it belongs in the URL or the history. */
const EVENT = "battlelab:show-room-sessions";

export function showRoomSessions(roomId: string): void {
  window.dispatchEvent(new CustomEvent<string>(EVENT, { detail: roomId }));
}

export function onShowRoomSessions(listener: (roomId: string) => void): () => void {
  const on = (e: Event) => listener((e as CustomEvent<string>).detail);
  window.addEventListener(EVENT, on);
  return () => window.removeEventListener(EVENT, on);
}
