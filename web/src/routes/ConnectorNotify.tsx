/** A messenger connector's notify route (#1841, #1746 P3b): a short copy of each bell event to
 *  ONE destination of the Commander's own, and the route's recent deliveries.
 *
 *  **The destination is attested, never typed.** It is chosen from the saved recipients the
 *  server already bound to this bot (no second destination model), and the server pins its
 *  identity when notify is switched on: a Telegram private chat's user id, the one other person in
 *  a Matrix room of just the bot and them, or the typed address. The page shows that identity and
 *  says what BattleLab can and can't verify. Every refusal is the server's own words.
 *
 *  **A Matrix connection can send to a room with other people instead (#2627 part 2).** That
 *  widens who reads the notifications, so it is never the default: "Only me" is. A room is one
 *  of the saved rooms, shown with how many people are in it NOW (read from the server when the
 *  choice is opened), and it is switched on only after the Commander ticks the line that says
 *  how many people will read. That number goes with the save, and the server refuses it when the
 *  room has changed. HQ's line is not offered for a room. No other connector has this choice.
 *
 *  **A route can be limited to chosen sources (#2801).** "From" is Everything unless the
 *  Commander picks "Only these": up to 20 workflows and automations, offered from the automations
 *  list the app already serves (read when the choice is opened). The limit only narrows, so the
 *  page never turns an empty list into "everything": Save is off, with the reason in words, until
 *  one source is picked or Everything is chosen. Every save sends `only` (`null` or the list):
 *  that is how the server tells this page from one loaded from an older build, which it refuses
 *  on a limited route. A picked source that no longer exists stays listed, marked in words.
 *
 *  **Nothing here changes the bell or the push.** A skipped notification (quiet hours, over the
 *  hourly cap) stays in the bell and is never sent later; the deliveries list says so. */
import { useCallback, useEffect, useRef, useState } from "react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  NOTIFY_CLASSES,
  NOTIFY_CLASSES_DEFAULT,
  NOTIFY_CLASS_HELP,
  NOTIFY_CLASS_LABEL,
  NOTIFY_ONLY_MAX,
  NOTIFY_SOURCE_KIND,
  NOTIFY_WINDOWS,
  deliveryWords,
  notifyEligible,
  notifyOffLine,
  notifyOnlyBody,
  notifySourceName,
  notifySourceOptions,
  sourceKey,
  type ConnectorDelivery,
  type ConnectorInstance,
  type NotifyClass,
  type NotifyOnlyEntry,
  type NotifySource,
  type RecipientCandidate,
} from "../lib/connectors";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

type Translate = (id: string, values?: Record<string, unknown>) => string;

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function windowLabel(t: Translate, s: number): string {
  if (s === 0) return t("connectors.notify.window.none");
  return s < 60
    ? t("connectors.notify.window.seconds", { s })
    : t("connectors.notify.window.minutes", { count: s / 60, m: String(s / 60) });
}

const SOURCES_FAILED = (): Said => keep("connectors.notify.sourcesFailed");

function when(t: Translate, ts: number): string {
  const d = new Date(ts * 1000);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return t("connectors.notify.yesterday", { time });
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

export function ConnectorNotify({
  inst,
  adapter,
  connector,
  busy,
  onChanged,
}: {
  inst: ConnectorInstance;
  adapter: string;
  /** The service's label ("Telegram"), for the disclosure. */
  connector: string;
  busy: boolean;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const product = useBrand().name;
  const n = inst.notify;
  const eligible = (inst.recipients ?? []).filter((r) =>
    notifyEligible(adapter, r.kind),
  );
  const [enabled, setEnabled] = useState(!!n?.enabled);
  const [dest, setDest] = useState(n?.destination || eligible[0]?.id || "");
  const [classes, setClasses] = useState<Set<NotifyClass>>(
    () => new Set(n?.classes ?? NOTIFY_CLASSES_DEFAULT),
  );
  const [windowS, setWindowS] = useState(n?.window_s ?? 60);
  const [quietOn, setQuietOn] = useState(!!n?.quiet);
  const [from, setFrom] = useState(n?.quiet?.from ?? "23:00");
  const [to, setTo] = useState(n?.quiet?.to ?? "07:00");
  const tz = n?.quiet?.tz ?? browserZone();
  const [cap, setCap] = useState(String(n?.cap_per_hour ?? 20));
  const [includeLine, setIncludeLine] = useState(!!n?.include_line);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [recent, setRecent] = useState<ConnectorDelivery[] | null>(null);
  const [recentError, setRecentError] = useState<Said | null>(null);
  const matrixKind = adapter === "matrix-cs";
  const [audience, setAudience] = useState<"private" | "room">(
    matrixKind && n?.audience === "room" ? "room" : "private",
  );
  /** The rooms as the server reads them now; `null` until asked, or while it is being read. */
  const [rooms, setRooms] = useState<RecipientCandidate[] | null>(null);
  const [roomsError, setRoomsError] = useState<Said | null>(null);
  /** The room and count the Commander ticked: `"<room id>:<count>"`. A changed count unticks. */
  const [confirmed, setConfirmed] = useState("");

  const loadRooms = useCallback(async () => {
    setRooms(null);
    setRoomsError(null);
    try {
      const r = await api.connectorCandidates(inst.id);
      setRooms(r.candidates);
    } catch (e) {
      setRoomsError(message(e, keep("connectors.notify.roomsFailed")));
    }
  }, [inst.id]);
  const roomsWanted = matrixKind && audience === "room";
  // Read when the choice is opened, and again each time it is opened: the count shown is the
  // room's count now, never one remembered from an earlier look.
  useEffect(() => {
    if (!roomsWanted) return;
    let alive = true;
    api
      .connectorCandidates(inst.id)
      .then((r) => {
        if (!alive) return;
        setRooms(r.candidates);
        setRoomsError(null);
      })
      .catch((e: unknown) => {
        if (alive) setRoomsError(message(e, keep("connectors.notify.roomsFailed")));
      });
    return () => {
      alive = false;
    };
  }, [roomsWanted, inst.id]);

  /** From (#2801): everything, or only the picked sources. */
  const [limited, setLimited] = useState(!!n?.only);
  const [picked, setPicked] = useState<NotifyOnlyEntry[]>(() => n?.only ?? []);
  /** What can be picked, as the server lists it now; `null` until read. */
  const [sources, setSources] = useState<
    (NotifySource & { name: string })[] | null
  >(null);
  const [sourcesError, setSourcesError] = useState<Said | null>(null);
  /** The picker's choice, added only by the Add button: arrowing through a closed select must
   *  never change the list by itself. */
  const [adding, setAdding] = useState("");
  const pickerRef = useRef<HTMLSelectElement>(null);
  const onlyRef = useRef<HTMLInputElement>(null);
  /** Add and Remove take their own button away (Add goes off, the row is gone), so focus is put
   *  back once the list has rendered: on the picker, or on "Only these" while the picker is off
   *  (the list not read yet). Never left on nothing. */
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const picker = pickerRef.current;
    (picker && !picker.disabled ? picker : onlyRef.current)?.focus();
  });
  const loadSources = useCallback(async () => {
    setSourcesError(null);
    try {
      const r = await api.automations();
      setSources(notifySourceOptions(r.automations ?? []));
    } catch (e) {
      setSourcesError(message(e, SOURCES_FAILED()));
    }
  }, []);
  // Read when "Only these" is opened (and for a route that is already limited), never for a
  // route that carries everything.
  useEffect(() => {
    if (!limited) return;
    let alive = true;
    api
      .automations()
      .then((r) => {
        if (!alive) return;
        setSources(notifySourceOptions(r.automations ?? []));
        setSourcesError(null);
      })
      .catch((e: unknown) => {
        if (alive) setSourcesError(message(e, SOURCES_FAILED()));
      });
    return () => {
      alive = false;
    };
  }, [limited]);

  const loadRecent = useCallback(async () => {
    try {
      const r = await api.connectorDeliveries(inst.id);
      setRecent(r.deliveries);
      setRecentError(null);
    } catch (e) {
      setRecentError(message(e, keep("connectors.notify.recentFailed")));
    }
  }, [inst.id]);

  useEffect(() => {
    let alive = true;
    api
      .connectorDeliveries(inst.id)
      .then((r) => {
        if (alive) setRecent(r.deliveries);
      })
      .catch((e: unknown) => {
        if (alive)
          setRecentError(message(e, keep("connectors.notify.recentFailed")));
      });
    return () => {
      alive = false;
    };
  }, [inst.id]);

  // The server's answer is the state: the card remounts this section (its key) when the route's
  // generation or switch changes, so a save or a change elsewhere is shown as the server says.

  if (!n) return null;
  const email = adapter === "smtp";
  const matrix = adapter === "matrix-cs";
  const chosen = eligible.find((r) => r.id === dest);
  const pinned =
    n.identity && n.identity.id === dest && n.enabled ? n.identity : null;
  const room = matrix && audience === "room";
  const fact = (id: string) => rooms?.find((c) => c.id === id);
  /** Why a saved room can't be picked now, in words; null when it can. */
  const roomOff = (id: string): string | null => {
    if (rooms === null) return null;
    const f = fact(id);
    if (!f) return t("connectors.notify.roomGone");
    if (f.unavailable) return f.unavailable;
    return typeof f.members === "number" ? null : t("connectors.notify.roomUnchecked");
  };
  const count = room ? fact(dest)?.members : undefined;
  /** Already on, to this room, as a room: nothing new is switched on by a save. */
  const roomKept =
    room && !!n.enabled && n.audience === "room" && n.destination === dest;
  const roomReady =
    !room ||
    roomKept ||
    (typeof count === "number" &&
      roomOff(dest) === null &&
      confirmed === `${dest}:${count}`);
  const capN = Number(cap);
  const capOk = Number.isInteger(capN) && capN >= 1 && capN <= 60;
  const canSwitchOn = !!n.enabled || (inst.notify_ok ?? false);
  const pickedKeys = new Set(picked.map(sourceKey));
  const offered = (sources ?? []).filter((o) => !pickedKeys.has(sourceKey(o)));
  const full = picked.length >= NOTIFY_ONLY_MAX;
  /** "Only these" with nothing picked is never saved: the server refuses an empty list, and it
   *  must never read as everything. */
  const noSource = limited && picked.length === 0;
  const goneCount = picked.filter((e) => e.gone).length;
  const namesUnread = picked.some((e) => e.unknown);
  const addSource = () => {
    const o = offered.find((x) => sourceKey(x) === adding);
    if (!o || full) return;
    setPicked((prev) =>
      prev.length >= NOTIFY_ONLY_MAX || prev.some((e) => sourceKey(e) === adding)
        ? prev
        : [...prev, o],
    );
    setAdding("");
    refocus.current = true;
  };
  const removeSource = (e: NotifySource) => {
    setPicked((prev) => prev.filter((x) => sourceKey(x) !== sourceKey(e)));
    refocus.current = true;
  };

  const save = async () => {
    setWorking(true);
    setError(null);
    try {
      await api.setConnectorNotify(inst.id, {
        enabled,
        destination_id: dest,
        classes: NOTIFY_CLASSES.filter((c) => classes.has(c)),
        window_s: windowS,
        quiet: quietOn ? { from, to, tz } : null,
        cap_per_hour: capN,
        include_line: room ? false : includeLine,
        // Only a Matrix connection has the choice, so only it sends the two fields.
        ...(matrix
          ? {
              audience,
              confirm_members:
                room && !roomKept && typeof count === "number" ? count : null,
            }
          : {}),
        // Always sent: null says everything, in so many words (#2801).
        only: notifyOnlyBody(limited, picked),
      });
      await onChanged();
      await loadRecent();
    } catch (e) {
      setError(message(e, keep("connectors.notify.saveFailed")));
      if (room && !roomKept) {
        // A refused room is a room that may have changed (someone joined, it became encrypted):
        // the tick is for a count that no longer holds, so it goes, and the rooms are read
        // again. The Commander confirms what the page shows now.
        setConfirmed("");
        void loadRooms();
      }
    } finally {
      setWorking(false);
    }
  };

  const identityLine = (): string => {
    if (email) return t("connectors.notify.identity.email", { dest, product });
    if (pinned && matrix)
      return t("connectors.notify.identity.matrixPinned", {
        label: pinned.label,
        member: pinned.member,
      });
    if (pinned)
      return t("connectors.notify.identity.telegram", { label: pinned.label, id: pinned.id });
    if (matrix) return t("connectors.notify.identity.matrix", { product });
    return chosen
      ? t("connectors.notify.identity.telegram", { label: chosen.label, id: chosen.id })
      : "";
  };

  const off = !n.enabled ? notifyOffLine(n.off) : null;
  const toggle = (c: NotifyClass, on: boolean) =>
    setClasses((prev) => {
      const next = new Set(prev);
      if (on) next.add(c);
      else next.delete(c);
      return next;
    });
  const idle = !working && !busy;

  return (
    <div className={styles.read} data-testid="connector-notify">
      {/* "Where notifications go" sends focus here with its Change button (#2801). */}
      <h4
        className={settings.subhead}
        id={`${inst.id}-notify-h`}
        tabIndex={-1}
      >
        {t("connectors.notify.title")}
      </h4>
      <p className={settings.hint}>
        {email
          ? t("connectors.notify.hintEmail", { product })
          : matrix
            ? t("connectors.notify.hintMatrix", { product })
            : t("connectors.notify.hintChat", { product })}
      </p>
      {off && (
        <p
          className={`${settings.callout} ${settings.calloutWarn}`}
          role="note"
          data-testid="connector-notify-off"
        >
          {off}
        </p>
      )}
      {!canSwitchOn && inst.notify_why && (
        <p className={settings.hint} data-testid="connector-notify-why">
          {inst.notify_why}
        </p>
      )}
      <label className={settings.aiToggle}>
        <input
          type="checkbox"
          checked={enabled}
          disabled={!idle || (!canSwitchOn && !enabled)}
          onChange={(e) => setEnabled(e.target.checked)}
          data-testid="connector-notify-enabled"
        />
        <span>{t("connectors.notify.enable")}</span>
      </label>
      {matrix && (
        <fieldset
          className={styles.notifySet}
          data-testid="connector-notify-audience"
        >
          <legend className={settings.hint}>{t("connectors.notify.sendTo")}</legend>
          <label className={styles.choice}>
            <input
              type="radio"
              name={`${inst.id}-notify-audience`}
              checked={audience === "private"}
              disabled={!idle}
              onChange={() => setAudience("private")}
            />
            <span className={styles.choiceTitle}>{t("connectors.notify.onlyMe")}</span>
            <span className={styles.choiceText}>{t("connectors.notify.onlyMeText")}</span>
          </label>
          <label className={styles.choice}>
            <input
              type="radio"
              name={`${inst.id}-notify-audience`}
              checked={audience === "room"}
              disabled={!idle}
              onChange={() => setAudience("room")}
            />
            <span className={styles.choiceTitle}>{t("connectors.notify.aRoom")}</span>
            <span className={styles.choiceText}>{t("connectors.notify.aRoomText")}</span>
          </label>
        </fieldset>
      )}
      {room ? (
        <>
          <fieldset
            className={styles.notifySet}
            data-testid="connector-notify-rooms"
          >
            <legend className={settings.hint}>{t("connectors.notify.savedRooms")}</legend>
            {eligible.length === 0 && (
              <p className={settings.hint}>{t("connectors.notify.noRoom")}</p>
            )}
            {eligible.map((r) => {
              const why = roomOff(r.id);
              const f = fact(r.id);
              return (
                <label
                  key={r.id}
                  className={`${styles.choice} ${why ? styles.choiceOff : ""}`}
                  data-testid="connector-notify-room"
                >
                  <input
                    type="radio"
                    name={`${inst.id}-notify-room`}
                    checked={dest === r.id}
                    disabled={!idle || why !== null}
                    onChange={() => setDest(r.id)}
                  />
                  <span className={styles.choiceTitle}>{r.label}</span>
                  <span className={styles.choiceText}>
                    {rooms === null
                      ? roomsError
                        ? t("connectors.notify.notRead")
                        : t("connectors.notify.readingRoom")
                      : why
                        ? typeof f?.members === "number"
                          ? t("connectors.notify.roomOffCounted", {
                              count: f.members,
                              n: String(f.members),
                              why,
                            })
                          : t("connectors.notify.roomOff", { why })
                        : t("connectors.notify.roomOk", {
                            count: f?.members ?? 0,
                            n: String(f?.members ?? 0),
                          })}
                  </span>
                </label>
              );
            })}
          </fieldset>
          {roomsError && (
            <p
              className={settings.err}
              role="alert"
              data-testid="connector-notify-rooms-error"
            >
              {said(t, roomsError)}
            </p>
          )}
          <div className={styles.actions}>
            <button
              type="button"
              className={settings.secBtn}
              disabled={!idle || (rooms === null && !roomsError)}
              onClick={() => void loadRooms()}
              data-testid="connector-notify-rooms-refresh"
            >
              {t("connectors.notify.readRoomsAgain")}
            </button>
          </div>
          <p
            className={settings.callout}
            data-testid="connector-notify-room-copy"
          >
            {t("connectors.notify.roomCopy", { product })}
          </p>
          {roomKept ? (
            <p
              className={settings.hint}
              data-testid="connector-notify-identity"
            >
              {typeof count === "number"
                ? t("connectors.notify.roomKeptCounted", {
                    room: chosen?.label ?? dest,
                    count,
                    n: String(count),
                  })
                : t("connectors.notify.roomKept", { room: chosen?.label ?? dest })}
            </p>
          ) : (
            typeof count === "number" &&
            roomOff(dest) === null && (
              <label className={`${settings.aiToggle} ${styles.confirmLine}`}>
                <input
                  type="checkbox"
                  checked={confirmed === `${dest}:${count}`}
                  disabled={!idle}
                  onChange={(e) =>
                    setConfirmed(e.target.checked ? `${dest}:${count}` : "")
                  }
                  data-testid="connector-notify-room-confirm"
                />
                <span>
                  {t("connectors.notify.roomConfirm", {
                    count,
                    n: String(count),
                    room: chosen?.label ?? dest,
                  })}
                </span>
              </label>
            )
          )}
        </>
      ) : (
        <>
          <div className={styles.notifyRow}>
            <label htmlFor={`${inst.id}-notify-dest`}>
              {t("connectors.notify.destLabel")}
            </label>
            <select
              id={`${inst.id}-notify-dest`}
              className={settings.aiInput}
              value={dest}
              disabled={!idle || eligible.length === 0}
              onChange={(e) => setDest(e.target.value)}
              data-testid="connector-notify-destination"
            >
              {eligible.length === 0 && (
                <option value="">{t("connectors.notify.noEligible")}</option>
              )}
              {eligible.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label} · {r.kind === "email" ? t("connectors.notify.addressKind") : r.kind}
                </option>
              ))}
            </select>
          </div>
          {dest && (
            <p
              className={settings.hint}
              data-testid="connector-notify-identity"
            >
              {identityLine()}
            </p>
          )}
        </>
      )}
      <fieldset className={styles.notifySet}>
        <legend className={settings.hint}>{t("connectors.notify.which")}</legend>
        {NOTIFY_CLASSES.map((c) => (
          <label key={c} className={settings.aiToggle}>
            <input
              type="checkbox"
              checked={classes.has(c)}
              disabled={!idle}
              onChange={(e) => toggle(c, e.target.checked)}
            />
            <span>
              {NOTIFY_CLASS_LABEL[c]}
              {NOTIFY_CLASS_HELP[c] && (
                <span className={styles.kindHelp}>{NOTIFY_CLASS_HELP[c]}</span>
              )}
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset className={styles.notifySet} data-testid="connector-notify-from">
        <legend className={settings.hint}>{t("connectors.notify.from")}</legend>
        <label className={styles.choice}>
          <input
            type="radio"
            name={`${inst.id}-notify-from`}
            checked={!limited}
            disabled={!idle}
            onChange={() => setLimited(false)}
          />
          <span className={styles.choiceTitle}>{t("connectors.notify.everything")}</span>
        </label>
        <label className={styles.choice}>
          <input
            ref={onlyRef}
            type="radio"
            name={`${inst.id}-notify-from`}
            checked={limited}
            disabled={!idle}
            onChange={() => setLimited(true)}
          />
          <span className={styles.choiceTitle}>{t("connectors.notify.onlyThese")}</span>
          <span className={styles.choiceText}>
            {t("connectors.notify.onlyTheseText", { max: NOTIFY_ONLY_MAX })}
          </span>
        </label>
      </fieldset>
      {limited && (
        <div className={styles.sourcesBlock} data-testid="connector-notify-only">
          {picked.length > 0 && (
            <ul className={styles.sources} aria-label={t("connectors.notify.chosenSources")}>
              {picked.map((e) => {
                const kind = NOTIFY_SOURCE_KIND[e.kind];
                const name = notifySourceName(e);
                return (
                  <li
                    key={sourceKey(e)}
                    className={`${styles.source} ${e.gone ? styles.sourceGone : ""}`}
                    data-state={e.gone ? "gone" : e.unknown ? "unknown" : "ok"}
                    data-testid="connector-notify-source"
                  >
                    <span className={styles.sourceKind}>{kind}</span>
                    <span className={styles.sourceName}>{name}</span>
                    <button
                      type="button"
                      className={settings.secBtnGhost}
                      disabled={!idle}
                      onClick={() => removeSource(e)}
                      aria-label={t("connectors.notify.removeSourceAria", { kind, name })}
                    >
                      {t("connectors.common.remove")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className={styles.notifyRow}>
            <select
              ref={pickerRef}
              className={settings.aiInput}
              value={adding}
              disabled={!idle || full || sources === null}
              onChange={(e) => setAdding(e.target.value)}
              aria-label={t("connectors.notify.pickAria")}
              data-testid="connector-notify-source-pick"
            >
              <option value="">
                {sources === null
                  ? sourcesError
                    ? t("connectors.notify.notRead")
                    : t("connectors.notify.readingSources")
                  : offered.length === 0
                    ? t("connectors.notify.nothingMore")
                    : t("connectors.notify.pick")}
              </option>
              {(["workflow", "automation"] as const).map((k) => {
                const group = offered.filter((o) => o.kind === k);
                return group.length ? (
                  <optgroup
                    key={k}
                    label={
                      k === "workflow"
                        ? t("connectors.notify.groupWorkflow")
                        : t("connectors.notify.groupAutomation")
                    }
                  >
                    {group.map((o) => (
                      <option key={sourceKey(o)} value={sourceKey(o)}>
                        {o.name ||
                          (k === "workflow"
                            ? t("connectors.notify.unnamedWorkflow")
                            : t("connectors.notify.unnamedAutomation"))}
                      </option>
                    ))}
                  </optgroup>
                ) : null;
              })}
            </select>
            <button
              type="button"
              className={settings.secBtnGhost}
              disabled={!idle || full || !adding}
              onClick={addSource}
              data-testid="connector-notify-source-add"
            >
              {t("connectors.common.add")}
            </button>
          </div>
          {full && (
            <p className={settings.hint} data-testid="connector-notify-source-full">
              {t("connectors.notify.full", { max: NOTIFY_ONLY_MAX })}
            </p>
          )}
          {sourcesError && (
            <>
              <p
                className={settings.err}
                role="alert"
                data-testid="connector-notify-sources-error"
              >
                {said(t, sourcesError)}
              </p>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={settings.secBtnGhost}
                  disabled={!idle}
                  onClick={() => void loadSources()}
                >
                  {t("connectors.notify.readAgain")}
                </button>
              </div>
            </>
          )}
          {goneCount > 0 && (
            <p
              className={`${settings.callout} ${settings.calloutWarn}`}
              role="note"
              data-testid="connector-notify-source-gone"
            >
              {t("connectors.notify.gone", { n: goneCount })}
            </p>
          )}
          {namesUnread && (
            <p className={settings.hint} data-testid="connector-notify-source-unknown">
              {t("connectors.notify.namesUnread")}
            </p>
          )}
          <p className={settings.hint}>{t("connectors.notify.onlyTheseOut")}</p>
        </div>
      )}
      <div className={styles.notifyRow}>
        <label htmlFor={`${inst.id}-notify-window`}>{t("connectors.notify.bundle")}</label>
        <select
          id={`${inst.id}-notify-window`}
          className={settings.aiInput}
          value={windowS}
          disabled={!idle}
          onChange={(e) => setWindowS(Number(e.target.value))}
        >
          {NOTIFY_WINDOWS.map((w) => (
            <option key={w} value={w}>
              {windowLabel(t, w)}
            </option>
          ))}
        </select>
      </div>
      <div className={styles.notifyRow}>
        <label className={settings.aiToggle}>
          <input
            type="checkbox"
            checked={quietOn}
            disabled={!idle}
            onChange={(e) => setQuietOn(e.target.checked)}
            data-testid="connector-notify-quiet"
          />
          <span>{t("connectors.notify.quiet")}</span>
        </label>
        <input
          type="time"
          className={`${settings.aiInput} ${styles.notifyTime}`}
          value={from}
          disabled={!idle || !quietOn}
          onChange={(e) => setFrom(e.target.value)}
          aria-label={t("connectors.notify.quietStart")}
        />
        <span>{t("connectors.notify.quietTo")}</span>
        <input
          type="time"
          className={`${settings.aiInput} ${styles.notifyTime}`}
          value={to}
          disabled={!idle || !quietOn}
          onChange={(e) => setTo(e.target.value)}
          aria-label={t("connectors.notify.quietEnd")}
        />
        <span className={styles.meta}>{tz}</span>
      </div>
      <div className={styles.notifyRow}>
        <label htmlFor={`${inst.id}-notify-cap`}>{t("connectors.notify.atMost")}</label>
        <input
          id={`${inst.id}-notify-cap`}
          type="number"
          min={1}
          max={60}
          inputMode="numeric"
          className={`${settings.aiInput} ${styles.notifyCap}`}
          value={cap}
          disabled={!idle}
          onChange={(e) => setCap(e.target.value)}
          data-testid="connector-notify-cap"
        />
        <span>{t("connectors.notify.perHour")}</span>
      </div>
      {!room && (
        <>
          <label className={settings.aiToggle}>
            <input
              type="checkbox"
              checked={includeLine}
              disabled={!idle}
              onChange={(e) => setIncludeLine(e.target.checked)}
              data-testid="connector-notify-line"
            />
            <span>{t("connectors.notify.includeLine")}</span>
          </label>
          <p className={settings.hint}>
            {t("connectors.notify.includeLineHint", { product, connector })}
          </p>
        </>
      )}
      <p className={settings.callout}>
        {email ? t("connectors.notify.skippedEmail") : t("connectors.notify.skippedEdit")}
      </p>
      {error && (
        <p
          className={settings.err}
          role="alert"
          data-testid="connector-notify-error"
        >
          {said(t, error)}
        </p>
      )}
      {noSource && (
        <p
          className={settings.hint}
          id={`${inst.id}-notify-save-why`}
          data-testid="connector-notify-save-why"
        >
          {t("connectors.notify.noSource")}
        </p>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={settings.secBtn}
          disabled={
            !idle ||
            !capOk ||
            noSource ||
            (enabled && (!dest || classes.size === 0 || !roomReady))
          }
          onClick={() => void save()}
          aria-describedby={noSource ? `${inst.id}-notify-save-why` : undefined}
          data-testid="connector-notify-save"
        >
          {working
            ? t("connectors.common.saving")
            : room && enabled && !roomKept
              ? t("connectors.notify.sendRoom")
              : t("connectors.notify.save")}
        </button>
      </div>
      <h4 className={settings.subhead}>{t("connectors.notify.recent")}</h4>
      {recentError ? (
        <p
          className={settings.hint}
          data-testid="connector-notify-recent-error"
        >
          {said(t, recentError)}
        </p>
      ) : recent && recent.length === 0 ? (
        <p className={settings.hint}>{t("connectors.notify.nothingSent")}</p>
      ) : (
        <ul className={styles.deliveries} data-testid="connector-notify-recent">
          {(recent ?? []).map((d) => {
            const [what, detail] = deliveryWords(d);
            const labels = d.members.map((m) => m.label);
            const about =
              labels.length > 1
                ? t("connectors.notify.events", {
                    n: labels.length,
                    labels: [...new Set(labels)].join(", "),
                  })
                : (labels[0] ?? "");
            return (
              <li
                key={d.id}
                data-state={d.state}
                data-testid="connector-notify-delivery"
              >
                <b>{what}</b>
                <span className={styles.meta}>
                  {" · "}
                  {when(t, d.at)}
                  {about ? ` · ${about}` : ""}
                  {d.audience === "room" ? ` · ${t("connectors.notify.toRoom")}` : ""}
                  {detail ? ` · ${detail}` : ""}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
