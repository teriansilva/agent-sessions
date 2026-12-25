/** Background work a bot's session still runs after its answer (#2547). A small reader, not a
 *  second pane: the session's snapshot once now and then every `BACKGROUND_READ_MS`, drawn with
 *  the API chat's own `BackgroundStrip`. One read at a time; the read in flight is aborted when
 *  this goes (the room is hidden or left, the bot got a new message, a live turn needs the slot).
 *  A read that reports no background work tells the room (`onNone`), which stops watching.
 *  Stopping the work is the session's own flow: the link opens it. */
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../../lib/api";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { sessionPathFromKey } from "../../lib/format";
import type { StructuredSnapshot } from "../../types/api";
import { BackgroundStrip } from "../structured/BackgroundStrip";
import { hasBackgroundJobs } from "../structured/structuredView";
import { BACKGROUND_READ_MS } from "./roomModel";
import styles from "./rooms.module.css";

export function BotBackground({ sessionKey, onNone }: { sessionKey: string; onNone: () => void }) {
  const t = useT();
  const [snap, setSnap] = useState<StructuredSnapshot | null>(null);
  const none = useRef(onNone);
  useEffect(() => {
    none.current = onNone;
  }, [onNone]);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    const read = async () => {
      try {
        const next = await api.structuredSnapshot(sessionKey, abort.signal);
        if (!alive) return;
        if (!hasBackgroundJobs(next)) {
          none.current();
          return; // released: no further read
        }
        setSnap(next);
      } catch {
        if (!alive) return; // an unreadable session is not "none": try again at the same pace
      }
      timer = setTimeout(() => void read(), BACKGROUND_READ_MS);
    };
    void read();
    return () => {
      alive = false;
      clearTimeout(timer);
      abort.abort();
    };
  }, [sessionKey]);
  if (!snap) return null;
  const to = sessionPathFromKey(sessionKey);
  return (
    <div className={styles.background} data-testid="room-bot-background">
      <BackgroundStrip snap={snap} />
      {to && (
        <p className={styles.did}>
          {rich(t("rooms.background.openToStop"), [(s) => <Link to={to}>{s}</Link>])}
        </p>
      )}
    </div>
  );
}
