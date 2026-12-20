/** Talk to HQ from this chat (#2739): a Telegram connector's private notify chat, or a Matrix
 *  connector's room of just the bot and the Commander, may also write to HQ, and HQ answers there.
 *
 *  **Off until the Commander turns it on, and only here.** The switch is the server's: the page
 *  sends `{enabled, generation}` and shows what the server answers. HQ can't switch it (the route
 *  refuses HQ's own requests). While a build can't turn it on at all, the server says why and the
 *  switch stays disabled with those words (the held state).
 *
 *  **Never the text.** The recent list shows when a message came, what kind it was and what
 *  became of it, and links to the HQ conversation it went to. A dropped message (someone else, a
 *  group, before the switch) shows only why it was dropped. */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import {
  inboundWords,
  type ConnectorInstance,
  type HqInbound,
} from "../lib/connectors";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

function message(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

function when(ts: number): string {
  const d = new Date(ts * 1000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

export function ConnectorHqInbound({
  inst,
  busy,
}: {
  inst: ConnectorInstance;
  busy: boolean;
}) {
  const product = useBrand().name;
  const [state, setState] = useState<HqInbound | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await api.connectorHqInbound(inst.id));
      setReadError(null);
    } catch (e) {
      setReadError(message(e, "Couldn’t read whether HQ reads this chat."));
    }
  }, [inst.id]);

  useEffect(() => {
    let alive = true;
    api
      .connectorHqInbound(inst.id)
      .then((r) => {
        if (alive) setState(r);
      })
      .catch((e: unknown) => {
        if (alive)
          setReadError(message(e, "Couldn’t read whether HQ reads this chat."));
      });
    return () => {
      alive = false;
    };
  }, [inst.id]);

  const flip = async (on: boolean) => {
    setWorking(true);
    setError(null);
    try {
      setState(await api.setConnectorHqInbound(inst.id, on, inst.generation));
    } catch (e) {
      setError(message(e, "Couldn’t change it."));
      await load();
    } finally {
      setWorking(false);
    }
  };

  const enabled = state?.enabled ?? false;
  const blocked = !enabled && state !== null && state.eligible !== null;
  const idle = !working && !busy && state !== null;

  return (
    <div className={styles.read} data-testid="connector-hq-inbound">
      <h4 className={settings.subhead}>Talk to HQ from this chat</h4>
      <p className={settings.hint}>
        Write to HQ in the chat your notifications go to, and HQ answers there.
        Files you send arrive as HQ attachments.
      </p>
      {readError ? (
        <p
          className={`${settings.callout} ${settings.calloutWarn}`}
          role="note"
          data-testid="connector-hq-inbound-read-error"
        >
          {readError}
        </p>
      ) : null}
      {blocked ? (
        <p className={settings.hint} data-testid="connector-hq-inbound-why">
          {state.eligible}
        </p>
      ) : null}
      {enabled && state && !state.holds && state.why_not ? (
        <p
          className={`${settings.callout} ${settings.calloutWarn}`}
          role="note"
          data-testid="connector-hq-inbound-paused"
        >
          Not reading this chat now: {state.why_not}. Switch it off and on to
          confirm again.
        </p>
      ) : null}
      <label className={settings.aiToggle}>
        <input
          type="checkbox"
          checked={enabled}
          disabled={!idle || (blocked && !enabled)}
          onChange={(e) => void flip(e.target.checked)}
          data-testid="connector-hq-inbound-enabled"
        />
        <span>HQ reads and answers this chat</span>
      </label>
      <ul className={settings.hint} data-testid="connector-hq-inbound-rules">
        <li>Your messages are HQ questions, under your own Authority setting.</li>
        <li>
          HQ tells you what it did. When it is unsure, it asks in plain words
          and your next message answers. Nothing is confirmed from the chat:
          what waits for you is decided in {product}.
        </li>
        <li>“stop” stops HQ’s running work.</li>
        <li>
          Messages from anyone else, from a group, from a room that is no
          longer just you and the bot, or from before you switched this on are
          dropped and never answered.
        </li>
      </ul>
      {error ? (
        <p
          className={settings.err}
          role="alert"
          data-testid="connector-hq-inbound-error"
        >
          {error}
        </p>
      ) : null}
      {state && state.recent.length > 0 ? (
        <>
          <h4 className={settings.subhead}>Recent messages</h4>
          <ul
            className={styles.deliveries}
            data-testid="connector-hq-inbound-recent"
          >
            {state.recent.map((m, i) => (
              <li key={`${m.at}:${i}`} data-outcome={m.outcome}>
                <b>{inboundWords(m)}</b>
                <span className={styles.meta}>
                  {" · "}
                  {when(m.at)}
                  {m.cid ? (
                    <>
                      {" · "}
                      <Link to={`/hq/c/${encodeURIComponent(m.cid)}`}>
                        Open in HQ
                      </Link>
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
