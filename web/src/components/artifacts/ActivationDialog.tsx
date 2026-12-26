/** Artifacts activation dialogs (#1932 P2, board 4): a session's, from its ⋯ menu, and a mission's,
 *  from the mission header's ⋯ menu. Both are the one OFF / PRIVATE / PUBLIC control.
 *
 *  **A change reaches the NEXT launch only** (the broker mints the tool where an agent process is
 *  born). So after a change the dialog re-reads what each running agent's next launch gets and,
 *  where that differs from what it had when the dialog opened, says so with the board's two
 *  wordings: Off → on "does not have the tool yet; it gets it at restart", Private ↔ Public "the
 *  new mode applies when the agent restarts". The notice sits on the neutral HUD edge, never a
 *  status colour (decision 4).
 *
 *  **There is no Restart now button.** The app has no action that restarts one session's agent
 *  in place (archive + unarchive relaunches, but it is not a restart and it is the operator's own
 *  act), so the notice states the fact and offers nothing it cannot do. */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Plug, RotateCcw } from "lucide-react";

import { useBrand } from "../../app/brand";
import {
  engineInfo,
  engineName,
  useEngineRoster,
} from "../../app/engineRoster";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { settingsPath } from "../../routes/settingsTabs";
import type { Mission, Session } from "../../types/api";
import type { ArtifactActivation, ArtifactMode } from "../../types/artifacts";
import { ActivationControl } from "./ActivationControl";
import { ArtifactDialog } from "./ArtifactDialog";
import {
  hasToolChannel,
  modeLabel,
  restartChange,
  restartLine,
  sourceWords,
  type RestartChange,
} from "./artifactModel";
import styles from "./artifacts.module.css";

const message = (e: unknown): Said =>
  e instanceof Error ? e.message : keep("artifactPanel.dialog.failed");

/** One running agent whose next launch now differs from what it had. */
interface Pending {
  key: string;
  engine: string;
  title: string;
  change: RestartChange;
}

/** `named`: say which session each line is about (a mission holds several). */
function RestartNotice({
  pending,
  named = false,
}: {
  pending: Pending[];
  named?: boolean;
}) {
  const t = useT();
  if (pending.length === 0) return null;
  return (
    <div
      className={styles.restart}
      role="status"
      data-testid="artifact-restart-notice"
    >
      <RotateCcw size={16} aria-hidden="true" />
      <p>
        {t("artifactPanel.restart.title")}
        {pending.map((p) => (
          <small key={p.key} data-change={p.change}>
            {named
              ? t("artifactPanel.restart.named", {
                  title: p.title,
                  line: restartLine(p.change, p.engine),
                })
              : restartLine(p.change, p.engine)}
          </small>
        ))}
      </p>
    </div>
  );
}

function GlobalOff() {
  const t = useT();
  return (
    <p className={`${styles.note} ${styles.spaced}`}>
      {rich(t("artifactPanel.dialog.globalOff"), [
        (s) => (
          <Link className={styles.link} to={settingsPath("artifacts")}>
            {s}
          </Link>
        ),
      ])}
    </p>
  );
}

export function SessionActivationDialog({
  session,
  onClose,
  returnFocusTo,
}: {
  /** At least the key and engine; the dialog reads the rest (cwd, running) when it is missing. */
  session: Pick<Session, "id" | "engine"> &
    Partial<Pick<Session, "title" | "cwd" | "running">>;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const brand = useBrand();
  useEngineRoster();
  const key = session.id;
  const [info, setInfo] = useState(session);
  const [act, setAct] = useState<ArtifactActivation | null>(null);
  const [before, setBefore] = useState<ArtifactMode | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");

  useEffect(() => {
    // No tool channel: there is no mode to read or set, only the reason to show.
    if (hasToolChannel(engineInfo(session.engine)) === false) return;
    let live = true;
    (async () => {
      let s = session;
      if (s.cwd === undefined || s.running === undefined) {
        s = { ...s, ...(await api.session(key).catch(() => ({}))) };
        if (live) setInfo(s);
      }
      const a = await api.artifactActivation("session", key, s.cwd);
      if (!live) return;
      setAct(a);
      setBefore(a.effective?.mode ?? null);
    })().catch((e) => live && setError(message(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once per dialog
  }, [key]);

  const channel = hasToolChannel(engineInfo(session.engine));
  const set = async (mode: ArtifactMode | null) => {
    if (busy || !act) return;
    setBusy(true);
    setError("");
    try {
      await api.setArtifactActivation("session", key, mode);
      const next = await api.artifactActivation("session", key, info.cwd);
      setAct(next);
      const change =
        before && next.effective
          ? restartChange(before, next.effective.mode)
          : null;
      setPending(
        change && info.running
          ? [{ key, engine: session.engine, title: info.title ?? key, change }]
          : [],
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const eff = act?.effective;
  const bold = (s: string) => <b>{s}</b>;
  const source =
    act === null ? null : act.mode !== null ? (
      before && eff && before !== eff.mode ? (
        rich(
          t("artifactPanel.session.setWas", protect({ mode: modeLabel(before) })),
          [bold],
        )
      ) : (
        t("artifactPanel.session.set")
      )
    ) : eff ? (
      rich(
        t(
          "artifactPanel.session.notSet",
          protect({
            mode: modeLabel(eff.mode),
            source: sourceWords(eff.source, brand.name),
          }),
        ),
        [bold],
      )
    ) : null;

  return (
    <ArtifactDialog
      tag={t("artifactPanel.dialog.tag")}
      value={t("artifactPanel.dialog.thisSession")}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="artifact-activation-session"
      actions={
        <button type="button" className={styles.ghost} onClick={onClose}>
          {t("app.dialog.common.close")}
        </button>
      }
    >
      <div className={styles.dmeta}>
        <span className={styles.eng}>{session.engine}</span>
        <span className={styles.ell}>{info.title ?? key}</span>
        {info.running && (
          <span className={styles.dot}>{t("artifactPanel.dialog.running")}</span>
        )}
      </div>
      {channel === false ? (
        <>
          <ActivationControl value={null} onChange={() => {}} disabled />
          <div
            className={`${styles.info} ${styles.spaced}`}
            data-testid="artifact-not-available"
          >
            <Plug size={16} aria-hidden="true" />
            <p>
              {rich(
                t(
                  "artifactPanel.session.notAvailable",
                  protect({ engine: engineName(session.engine), product: brand.name }),
                ),
                [bold],
              )}
            </p>
          </div>
        </>
      ) : act === null ? (
        <p className={styles.status} role="status">
          {said(t, error) || t("artifactPanel.dialog.reading")}
        </p>
      ) : (
        <>
          <ActivationControl
            value={act.mode}
            onChange={(m) => void set(m)}
            busy={busy}
            source={source}
            clearLabel={t("artifactPanel.session.clear")}
            testId="artifact-activation-control"
          />
          {!act.enabled && <GlobalOff />}
          <RestartNotice pending={pending} />
          {pending.length === 0 && (
            <p className={`${styles.note} ${styles.spaced}`}>
              {rich(t("artifactPanel.session.publishes"), [
                (s) => <span className={styles.mono}>{s}</span>,
                bold,
              ])}
            </p>
          )}
          {error && (
            <p className={styles.error} role="alert">
              {said(t, error)}
            </p>
          )}
        </>
      )}
    </ArtifactDialog>
  );
}

interface Held {
  key: string;
  engine: string;
  title: string;
  cwd?: string;
  running: boolean;
  mode: ArtifactMode | null;
}

/** At most this many held sessions are read for the restart notice: a mission holds a handful. */
const HELD_MAX = 12;

export function MissionActivationDialog({
  mission,
  onClose,
  returnFocusTo,
}: {
  mission: Pick<Mission, "id" | "title" | "sessions" | "cwd">;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const [act, setAct] = useState<ArtifactActivation | null>(null);
  const [held, setHeld] = useState<Held[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const keys = mission.sessions
    .filter((s) => !s.removed_at)
    .map((s) => s.session_key)
    .slice(0, HELD_MAX);

  const readHeld = useCallback(
    async (known?: Held[]): Promise<Held[]> =>
      Promise.all(
        keys.map(async (key) => {
          const s: Partial<Session> =
            known?.find((h) => h.key === key) ??
            (await api.session(key).catch(() => ({})));
          const cwd = s.cwd ?? mission.cwd ?? undefined;
          const a = await api
            .artifactActivation("session", key, cwd)
            .catch(() => null);
          return {
            key,
            engine: s.engine ?? key.split(":")[0],
            title: s.title ?? key,
            cwd,
            running: !!s.running,
            mode: a?.effective?.mode ?? null,
          };
        }),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the held list is read once per dialog
    [mission.id],
  );

  useEffect(() => {
    let live = true;
    Promise.all([api.artifactActivation("mission", mission.id), readHeld()])
      .then(([a, h]) => {
        if (!live) return;
        setAct(a);
        setHeld(h);
      })
      .catch((e) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, [mission.id, readHeld]);

  const set = async (mode: ArtifactMode | null) => {
    if (busy || !act) return;
    setBusy(true);
    setError("");
    try {
      await api.setArtifactActivation("mission", mission.id, mode);
      const [a, after] = await Promise.all([
        api.artifactActivation("mission", mission.id),
        readHeld(held),
      ]);
      setAct(a);
      const next: Pending[] = [];
      for (const h of after) {
        const was = held.find((x) => x.key === h.key)?.mode;
        const change = was && h.mode ? restartChange(was, h.mode) : null;
        if (change && h.running)
          next.push({ key: h.key, engine: h.engine, title: h.title, change });
      }
      setPending(next);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const source =
    act === null
      ? null
      : act.mode !== null
        ? t("artifactPanel.mission.set")
        : t("artifactPanel.mission.notSet");

  return (
    <ArtifactDialog
      tag={t("artifactPanel.dialog.tag")}
      value={t("artifactPanel.dialog.mission")}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="artifact-activation-mission"
      actions={
        <button type="button" className={styles.ghost} onClick={onClose}>
          {t("app.dialog.common.close")}
        </button>
      }
    >
      <div className={styles.dmeta}>
        <span className={styles.ell}>{mission.title}</span>
        <span className={styles.dot}>
          {t("artifactPanel.mission.sessions", {
            count: keys.length,
            n: String(keys.length),
          })}
        </span>
      </div>
      {act === null ? (
        <p className={styles.status} role="status">
          {said(t, error) || t("artifactPanel.dialog.reading")}
        </p>
      ) : (
        <>
          <ActivationControl
            value={act.mode}
            onChange={(m) => void set(m)}
            busy={busy}
            label={t("artifactPanel.mission.label")}
            source={source}
            clearLabel={t("artifactPanel.mission.clear")}
            testId="artifact-activation-control"
          />
          {!act.enabled && <GlobalOff />}
          <RestartNotice pending={pending} named />
          <p className={`${styles.note} ${styles.spaced}`}>
            {t("artifactPanel.mission.shelf")}
          </p>
          {error && (
            <p className={styles.error} role="alert">
              {said(t, error)}
            </p>
          )}
        </>
      )}
    </ArtifactDialog>
  );
}
