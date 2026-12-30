/** People who can talk to HQ in a Matrix room (#2991): per room, whom HQ answers there, and the
 *  guardrails it gets for the room and for each person.
 *
 *  **Nothing is on until it is saved here.** Each room is its own draft and its own save, and the
 *  page then shows what the server answers. HQ can't change it (the route refuses HQ's requests).
 *
 *  **Who is in a room is the server's answer**, read from the homeserver when the list loads; there
 *  is no field to type an id into. A display name is shown with its Matrix id, never alone. */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { ApiError, api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  inboundWords,
  type ConnectorInstance,
  type HqRoom,
} from "../lib/connectors";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

/** The server's limit (`share_guardrails.MAX_GUARDRAILS`). */
const GUARDRAILS_MAX = 8000;

type Draft = { on: boolean; words: string; people: Record<string, string> };

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

function draftOf(r: HqRoom): Draft {
  return {
    on: r.enabled,
    words: r.guardrails,
    people: Object.fromEntries(
      r.people.filter((p) => p.picked).map((p) => [p.id, p.guardrails]),
    ),
  };
}

function same(a: Draft, b: Draft): boolean {
  if (!a.on && !b.on) return true;
  const ids = Object.keys(a.people);
  return (
    a.on === b.on &&
    a.words === b.words &&
    ids.length === Object.keys(b.people).length &&
    ids.every((id) => a.people[id] === b.people[id])
  );
}

function Guardrails({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <label className={styles.guardrails}>
      <span className={styles.meta}>{label}</span>
      <textarea
        className={settings.aiInput}
        rows={2}
        maxLength={GUARDRAILS_MAX}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function Room({
  room,
  inst,
  busy,
  onSaved,
}: {
  room: HqRoom;
  inst: ConnectorInstance;
  busy: boolean;
  onSaved: (room: HqRoom) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<Draft>(() => draftOf(room));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const off = busy || saving;
  const nobody = draft.on && Object.keys(draft.people).length === 0;
  const dirty = !same(draft, draftOf(room));
  // One that stopped holding (a new password, another bot) is confirmed again by saving it.
  const canSave = !off && !nobody && (dirty || (room.enabled && !room.holds));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(
        await api.setConnectorHqRoom(inst.id, {
          room: room.id,
          enabled: draft.on,
          people: Object.entries(draft.people).map(([id, guardrails]) => ({ id, guardrails })),
          guardrails: draft.words,
          generation: inst.generation,
        }),
      );
    } catch (e) {
      setError(message(e, keep("connectors.hqRooms.saveFailed")));
    } finally {
      setSaving(false);
    }
  };

  const setPerson = (id: string, words: string | null) =>
    setDraft((d) => {
      const people = { ...d.people };
      if (words === null) delete people[id];
      else people[id] = words;
      return { ...d, people };
    });

  return (
    <li className={styles.hqRoom} data-testid="connector-hq-room">
      <label className={settings.aiToggle}>
        <input
          type="checkbox"
          checked={draft.on}
          disabled={off || (!!room.unavailable && !draft.on)}
          onChange={(e) => setDraft({ ...draft, on: e.target.checked })}
        />
        <span>
          <b>{room.label}</b>
          <span className={styles.meta}>
            {" · "}
            {t("connectors.hqRooms.people", { n: room.people.length + room.more_people })}
            {room.unavailable
              ? ` · ${t("connectors.recipients.cantUse", { why: room.unavailable })}`
              : ""}
          </span>
        </span>
      </label>
      {room.enabled && !room.holds && room.why_not ? (
        <p className={`${settings.callout} ${settings.calloutWarn}`} role="note">
          {t("connectors.hqRooms.paused", { why: room.why_not })}
        </p>
      ) : null}
      {draft.on ? (
        <>
          <Guardrails
            label={t("connectors.hqRooms.roomGuardrails")}
            value={draft.words}
            disabled={off}
            onChange={(words) => setDraft({ ...draft, words })}
          />
          <ul className={styles.recipients}>
            {room.people.map((p) => {
              const picked = p.id in draft.people;
              return (
                <li key={p.id} data-testid="connector-hq-person">
                  <label className={settings.aiToggle}>
                    <input
                      type="checkbox"
                      checked={picked}
                      disabled={off}
                      onChange={(e) => setPerson(p.id, e.target.checked ? p.guardrails : null)}
                    />
                    <span>
                      <b>{p.name}</b>
                      {p.name !== p.id ? <span className={styles.meta}>{` · ${p.id}`}</span> : null}
                    </span>
                  </label>
                  {picked ? (
                    <Guardrails
                      label={t("connectors.hqRooms.personGuardrails", { name: p.name })}
                      value={draft.people[p.id]}
                      disabled={off}
                      onChange={(words) => setPerson(p.id, words)}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
          {room.more_people > 0 ? (
            <p className={settings.hint}>
              {t("connectors.hqRooms.more", { n: room.more_people })}
            </p>
          ) : null}
          {nobody ? <p className={settings.hint}>{t("connectors.hqRooms.nobody")}</p> : null}
        </>
      ) : null}
      {error ? (
        <p className={settings.err} role="alert">
          {said(t, error)}
        </p>
      ) : null}
      {dirty || (room.enabled && !room.holds) ? (
        <div className={styles.actions}>
          <button
            type="button"
            className={settings.secBtn}
            disabled={!canSave}
            onClick={() => void save()}
          >
            {saving ? t("connectors.common.saving") : t("connectors.hqRooms.save")}
          </button>
        </div>
      ) : null}
      {room.recent.length > 0 ? (
        <ul className={styles.deliveries} data-testid="connector-hq-room-recent">
          {room.recent.map((m, i) => (
            <li key={`${m.at}:${i}`} data-outcome={m.outcome}>
              <b>{inboundWords(m)}</b>
              <span className={styles.meta}>
                {m.name ? ` · ${m.name}` : ""}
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
      ) : null}
    </li>
  );
}

export function ConnectorHqRooms({ inst, busy }: { inst: ConnectorInstance; busy: boolean }) {
  const t = useT();
  const [rooms, setRooms] = useState<HqRoom[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [loading, setLoading] = useState(true);
  // A saved room is drawn again from the server's answer; the others keep their open drafts.
  const [round, setRound] = useState<Record<string, number>>({});

  const read = useCallback(
    (offset: number) =>
      api
        .connectorHqRooms(inst.id, offset)
        .then((r) => {
          setError(null);
          setNext(r.next_offset);
          setRooms((prev) => {
            const kept = offset ? (prev ?? []) : [];
            const known = new Set(kept.map((x) => x.id));
            return [...kept, ...r.rooms.filter((x) => !known.has(x.id))];
          });
        })
        .catch((e: unknown) => setError(message(e, keep("connectors.hqRooms.readFailed"))))
        .finally(() => setLoading(false)),
    [inst.id],
  );

  useEffect(() => {
    void read(0);
  }, [read]);

  const again = (offset: number) => {
    setLoading(true);
    void read(offset);
  };

  const saved = (now: HqRoom) => {
    setRooms((prev) => (prev ?? []).map((r) => (r.id === now.id ? now : r)));
    setRound((prev) => ({ ...prev, [now.id]: (prev[now.id] ?? 0) + 1 }));
  };

  return (
    <div className={styles.read} data-testid="connector-hq-rooms">
      <h4 className={settings.subhead}>{t("connectors.hqRooms.title")}</h4>
      <p className={settings.hint}>{t("connectors.hqRooms.hint")}</p>
      {error ? (
        <p className={settings.err} role="alert">
          {said(t, error)}
        </p>
      ) : null}
      {rooms?.length === 0 ? (
        <p className={settings.hint}>{t("connectors.hqRooms.empty")}</p>
      ) : null}
      {rooms && rooms.length > 0 ? (
        <ul className={styles.recipients}>
          {rooms.map((r) => (
            <Room
              key={`${r.id}:${round[r.id] ?? 0}`}
              room={r}
              inst={inst}
              busy={busy}
              onSaved={saved}
            />
          ))}
        </ul>
      ) : null}
      <p className={settings.hint}>{t("connectors.hqRooms.noLock")}</p>
      {loading || error || next !== null ? (
        <div className={styles.actions}>
          <button
            type="button"
            className={settings.secBtnGhost}
            disabled={loading || busy}
            onClick={() => again(error ? 0 : (next ?? 0))}
          >
            {loading
              ? t("connectors.recipients.looking")
              : error
                ? t("connectors.hqRooms.retry")
                : t("connectors.hqRooms.moreRooms")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
