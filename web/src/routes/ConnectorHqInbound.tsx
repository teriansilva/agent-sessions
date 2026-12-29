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
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  inboundWords,
  type ConnectorInstance,
  type HqInbound,
} from "../lib/connectors";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

/** The word that stops HQ's running work: the server matches it as typed, in every language. */
const STOP_WORD = "stop";

function message(e: unknown, fallback: Said): Said {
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
  const t = useT();
  const product = useBrand().name;
  const [state, setState] = useState<HqInbound | null>(null);
  const [readError, setReadError] = useState<Said | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [working, setWorking] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await api.connectorHqInbound(inst.id));
      setReadError(null);
    } catch (e) {
      setReadError(message(e, keep("connectors.hqInbound.readFailed")));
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
          setReadError(message(e, keep("connectors.hqInbound.readFailed")));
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
      setError(message(e, keep("connectors.hqInbound.changeFailed")));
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
      <h4 className={settings.subhead}>{t("connectors.hqInbound.title")}</h4>
      <p className={settings.hint}>{t("connectors.hqInbound.hint")}</p>
      {readError ? (
        <p
          className={`${settings.callout} ${settings.calloutWarn}`}
          role="note"
          data-testid="connector-hq-inbound-read-error"
        >
          {said(t, readError)}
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
          {t("connectors.hqInbound.paused", { why: state.why_not })}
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
        <span>{t("connectors.hqInbound.toggle")}</span>
      </label>
      <ul className={settings.hint} data-testid="connector-hq-inbound-rules">
        <li>{t("connectors.hqInbound.ruleQuestions")}</li>
        <li>{t("connectors.hqInbound.ruleUnsure", { product })}</li>
        <li>{t("connectors.hqInbound.ruleStop", { word: STOP_WORD })}</li>
        <li>{t("connectors.hqInbound.ruleDropped")}</li>
      </ul>
      {error ? (
        <p
          className={settings.err}
          role="alert"
          data-testid="connector-hq-inbound-error"
        >
          {said(t, error)}
        </p>
      ) : null}
      {state && state.recent.length > 0 ? (
        <>
          <h4 className={settings.subhead}>{t("connectors.hqInbound.recent")}</h4>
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
                        {t("connectors.hqInbound.open")}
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
