/** Bars above and below an API session's conversation the operator closed on this device.
 *  Each entry is bound to WHICH occurrence was closed (`mark`), so a new one shows again: the
 *  taken-over bar to the driver's generation, the memory warning to its episode (the pane forgets
 *  it once the warning clears or turns critical). A display preference only: closing a bar
 *  changes nothing on the server. Blocked storage keeps the choice for this page load. */
import { useCallback, useState } from "react";

const STORE = "battlelab:bar-dismissals";
/** The newest closings kept: the oldest go first. */
const KEEP = 100;

type Entry = [id: string, mark: number];
let memory: Entry[] = [];

function read(): Entry[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORE) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (e): e is Entry => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "number",
    );
  } catch {
    return memory;
  }
}

function write(entries: Entry[]) {
  memory = entries.slice(-KEEP);
  try {
    localStorage.setItem(STORE, JSON.stringify(memory));
  } catch {
    /* kept in `memory` */
  }
}

export function useBarDismissal(id: string, mark: number) {
  const [, redraw] = useState(0);
  const dismissed = read().some((e) => e[0] === id && e[1] === mark);
  const dismiss = useCallback(() => {
    write([...read().filter((e) => e[0] !== id), [id, mark]]);
    redraw((n) => n + 1);
  }, [id, mark]);
  const forget = useCallback(() => {
    const entries = read();
    if (!entries.some((e) => e[0] === id)) return;
    write(entries.filter((e) => e[0] !== id));
    redraw((n) => n + 1);
  }, [id]);
  return { dismissed, dismiss, forget };
}
