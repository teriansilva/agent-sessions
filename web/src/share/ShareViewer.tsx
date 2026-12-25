import { Users } from "lucide-react";
import { useBrand } from "../app/brand";
import { useCallback, useEffect, useRef, useState } from "react";
import { expiryChip, modeChip, nowSeconds, presentChip } from "../lib/shareFormat";
import { ApiView } from "./ApiView";
import { RoomVisitorView } from "./RoomVisitorView";
import {
  PublicError,
  VIEWER_PATH,
  publicApi,
  tokenFromPath,
  type Unlocked,
} from "./publicApi";
import styles from "./ShareViewer.module.css";
import { PublicBar } from "../components/public/PublicBar";
import { Atmosphere } from "../components/hud/Atmosphere";
import { Loader } from "../components/hud/Loader";
import { followDeviceMotion } from "../theme/motion";
import { useViewerT } from "../lib/i18n/useViewerT";
import { keep, said, type Said } from "../lib/i18n/said";

type Phase =
  | { kind: "loading" }
  | { kind: "password"; error: Said | null; busy: boolean }
  | { kind: "unavailable" }
  | { kind: "relink" }
  | { kind: "nocookie" }
  | { kind: "offline"; message: Said }
  | { kind: "open"; unlocked: Unlocked };

/** The public viewer (#1404 P4): what someone opening `/p/<token>` sees.
 *
 *  1. The token in the address bar is traded for a share cookie (`POST /api/public/unlock`), with
 *     the password when the link has one.
 *  2. On success the address bar moves to `/p/` (`history.replaceState`): the token no longer sits
 *     in the bar, and the current back/forward entry is rewritten. (The browser's own history of
 *     visited URLs still holds the link it was opened with — nothing a page can change.) A reload
 *     on `/p/` asks `GET /api/public/share`, which the cookie answers. The token is kept in memory
 *     only, to unlock again if the 12 h cookie runs out — at most once a minute, so a browser that
 *     refuses the cookie gets a plain explanation instead of an unlock loop.
 *  3. Any 404 is the same "this link no longer works" — revoked, expired, wrong, or the session is
 *     gone — exactly as the server makes them indistinguishable. */
/** A re-unlock sooner than this after the last one means the cookie isn't being kept. */
const REUNLOCK_MIN_MS = 60_000;

/** `/p/<token>` or the bare `/p/` the viewer moves to. Anything else under `/p/` (a link a chat app
 *  mangled with a trailing `.` or `)`) is a link that can't work, not one to "open again". */
function mangled(pathname: string): boolean {
  return !tokenFromPath(pathname) && !/^\/p\/?$/.test(pathname);
}

export function ShareViewer() {
  const t = useViewerT();
  const product = useBrand().name;
  const token = useRef<string | null>(tokenFromPath(window.location.pathname));
  const [broken] = useState(() => mangled(window.location.pathname));
  const lastUnlock = useRef(0);
  const lastName = useRef<string | null>(null);
  /** How many have the session open (#1931), as the open API view last read it. */
  const [present, setPresent] = useState<number | null>(null);
  // The atmosphere's motion (#1596): no stored setting on this page, so the mode follows the
  // device's reduced-motion setting LIVE, and the viewer owns the hidden-tab / idle pause
  // (`data-motion-paused`) — what MotionProvider does in the SPA. main.tsx sets the mode pre-paint.
  useEffect(() => followDeviceMotion(), []);
  const [phase, setPhase] = useState<Phase>(() =>
    mangled(window.location.pathname)
      ? { kind: "unavailable" }
      : { kind: "loading" },
  );
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);

  const opened = useCallback((unlocked: Unlocked, viaToken = false) => {
    if (viaToken) lastUnlock.current = Date.now();
    lastName.current = unlocked.share.name;
    if (window.location.pathname !== VIEWER_PATH) {
      window.history.replaceState(null, "", VIEWER_PATH);
    }
    setPassword("");
    setPhase({ kind: "open", unlocked });
  }, []);

  const failed = useCallback((e: unknown) => {
    if (e instanceof PublicError) {
      if (e.status === 404) return setPhase({ kind: "unavailable" });
      if (e.status === 401 && e.body.password_required) {
        return setPhase({ kind: "password", error: null, busy: false });
      }
      if (e.status === 401) return setPhase({ kind: "relink" });
      if (e.status === 0 || e.status >= 500)
        return setPhase({ kind: "offline", message: e.said });
    }
    setPhase({
      kind: "offline",
      message: keep("shareViewer.offline.openFailed"),
    });
  }, []);

  /** Trade the token (or, after a reload on `/p/`, the cookie) for the visitor's link. */
  const begin = useCallback(() => {
    if (broken) return;
    const t = token.current;
    if (t)
      publicApi
        .unlock(t, undefined, lastName.current)
        .then((u) => opened(u, true), failed);
    else publicApi.share().then((u) => opened(u), failed);
  }, [broken, opened, failed]);

  const start = useCallback(() => {
    setPhase({ kind: "loading" });
    begin();
  }, [begin]);

  useEffect(() => {
    begin();
  }, [begin]);

  /** The cookie stopped working mid-visit (12 h cap): unlock again with the token we still hold,
   *  or ask for the link again when a reload already dropped it. */
  const expired = useCallback(() => {
    if (!token.current) setPhase({ kind: "relink" });
    else if (Date.now() - lastUnlock.current < REUNLOCK_MIN_MS)
      setPhase({ kind: "nocookie" });
    else start();
  }, [start]);

  const gone = useCallback(() => setPhase({ kind: "unavailable" }), []);

  /** Ask the cookie which link it holds now. Another tab may have unlocked again (a new CSRF
   *  token) or opened a different link (a different share) since this page did: take what the
   *  server says, so this tab keeps working and never shows one link under another's name. */
  const recheck = useCallback(async () => {
    try {
      const u = await publicApi.share();
      lastName.current = u.share.name;
      setPhase((p) =>
        p.kind === "open" &&
        p.unlocked.csrf === u.csrf &&
        JSON.stringify(p.unlocked.share) === JSON.stringify(u.share)
          ? p
          : { kind: "open", unlocked: u },
      );
    } catch (e) {
      if (e instanceof PublicError && e.status === 404) gone();
      else if (e instanceof PublicError && e.status === 401) expired();
    }
  }, [gone, expired]);

  const submitPassword = async () => {
    const t = token.current;
    if (!t || !password) return;
    setPhase({ kind: "password", error: null, busy: true });
    try {
      opened(await publicApi.unlock(t, password, lastName.current), true);
    } catch (e) {
      if (e instanceof PublicError && e.status === 401) {
        const left = e.body.tries_left;
        setPhase({
          kind: "password",
          busy: false,
          error:
            typeof left === "number"
              ? keep("shareViewer.password.wrongTriesLeft", { count: left, n: left })
              : keep("shareViewer.password.wrong"),
        });
      } else if (e instanceof PublicError && e.status === 429) {
        setPhase({
          kind: "password",
          busy: false,
          error: keep("shareViewer.password.tooMany"),
        });
      } else {
        failed(e);
      }
    }
  };

  const open = phase.kind === "open" ? phase.unlocked : null;
  // A view that is not open (or not an API link) shows no count: ApiView reports null on unmount.
  const shownPresent = open && open.share.kind === "api" ? present : null;
  const now = nowSeconds();

  return (
    <>
      {/* The app's atmosphere behind every phase (#1596); it follows the motion mode by itself. */}
      <Atmosphere />
      <div
        className={styles.page}
        data-testid="share-viewer"
        data-phase={phase.kind}
      >
        <PublicBar>
          {open ? (
            <>
              <span className={styles.title}>
                {open.share.title ||
                  (open.share.kind === "room" ? t("shareViewer.bar.sharedRoom") : t("shareViewer.bar.sharedSession"))}
              </span>
              <span className={styles.facts}>
                {shownPresent != null && (
                  // #1931: how many have this session open — a count, never who.
                  <span
                    className={`${styles.chip} ${styles.chipPresent}`}
                    data-testid="share-present"
                    title={t("shareViewer.bar.presentTitle")}
                  >
                    <Users size={12} aria-hidden="true" />
                    {presentChip(shownPresent)}
                  </span>
                )}
                <span className={`${styles.chip} ${styles.chipMode}`}>
                  {open.share.kind === "room" && open.share.mode === "send"
                    ? t("shareViewer.bar.canWrite")
                    : modeChip(open.share.mode)}
                </span>
                {open.share.expires_at != null && (
                  <span className={styles.chip}>
                    {expiryChip(open.share.expires_at, now)}
                  </span>
                )}
              </span>
            </>
          ) : (
            <span className={styles.sub}>{t("shareViewer.bar.sharedSession")}</span>
          )}
        </PublicBar>

        {phase.kind === "loading" && (
          <main className={styles.center}>
            <div className={styles.loading}>
              <Loader kind="radar" label={t("shareViewer.loading")} />
            </div>
          </main>
        )}

        {phase.kind === "password" && (
          <main className={styles.center}>
            <form
              className={styles.card}
              data-testid="share-password-gate"
              onSubmit={(e) => {
                e.preventDefault();
                void submitPassword();
              }}
            >
              <p className={styles.tag}>{t("shareViewer.password.tag")}</p>
              <h1 className={styles.h1}>{t("shareViewer.password.heading", { product })}</h1>
              <p className={styles.muted}>{t("shareViewer.password.lede")}</p>
              <label className={styles.label} htmlFor="share-pw">
                {t("shareViewer.password.label")}
              </label>
              <div className={styles.pwRow}>
                <input
                  id="share-pw"
                  className={styles.input}
                  type={showPw ? "text" : "password"}
                  autoComplete="current-password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  className={styles.ghost}
                  aria-pressed={showPw}
                  onClick={() => setShowPw((v) => !v)}
                >
                  {showPw ? t("shareViewer.password.hide") : t("shareViewer.password.show")}
                </button>
              </div>
              {phase.error && (
                <p className={styles.error} role="alert">
                  {said(t, phase.error)}
                </p>
              )}
              <button
                type="submit"
                className={styles.primary}
                disabled={phase.busy || !password}
              >
                {phase.busy ? t("shareViewer.password.opening") : t("shareViewer.password.open")}
              </button>
            </form>
          </main>
        )}

        {phase.kind === "unavailable" && (
          <main className={styles.center}>
            <div className={styles.notice} data-testid="share-unavailable">
              <p className={styles.tag}>{t("shareViewer.unavailable.tag")}</p>
              <h1 className={styles.h1}>{t("shareViewer.unavailable.heading")}</h1>
              <p className={styles.muted}>{t("shareViewer.unavailable.body")}</p>
            </div>
          </main>
        )}

        {phase.kind === "relink" && (
          <main className={styles.center}>
            <div className={styles.notice} data-testid="share-relink">
              <p className={styles.tag}>{t("shareViewer.relink.tag")}</p>
              <h1 className={styles.h1}>{t("shareViewer.relink.heading")}</h1>
              <p className={styles.muted}>{t("shareViewer.relink.body")}</p>
            </div>
          </main>
        )}

        {phase.kind === "nocookie" && (
          <main className={styles.center}>
            <div className={styles.notice} data-testid="share-nocookie">
              <p className={styles.tag}>{t("shareViewer.nocookie.tag")}</p>
              <h1 className={styles.h1}>{t("shareViewer.nocookie.heading")}</h1>
              <p className={styles.muted}>{t("shareViewer.nocookie.body")}</p>
            </div>
          </main>
        )}

        {phase.kind === "offline" && (
          <main className={styles.center}>
            <div className={styles.notice} data-testid="share-offline">
              <p className={styles.tag}>{t("shareViewer.offline.tag")}</p>
              <h1 className={styles.h1}>{said(t, phase.message)}</h1>
              <button type="button" className={styles.primary} onClick={start}>
                {t("shareViewer.offline.retry")}
              </button>
            </div>
          </main>
        )}

        {open && open.share.kind === "api" && (
          <ApiView
            onPresent={setPresent}
            // One view per link: a different link (another tab re-unlocked) is a fresh mount —
            // no snapshot, cursor or composer state carries over from the old one.
            key={open.share.link}
            unlocked={open}
            onShare={(share) => {
              lastName.current = share.name;
              setPhase({ kind: "open", unlocked: { ...open, share } });
            }}
            onGone={gone}
            onExpired={expired}
            onRecheck={recheck}
          />
        )}

        {open && open.share.kind === "room" && (
          // A room's link (#2527 P5): its own view, one per link like the API view.
          <RoomVisitorView
            key={open.share.link}
            unlocked={open}
            onShare={(share) => {
              lastName.current = share.name;
              setPhase({ kind: "open", unlocked: { ...open, share } });
            }}
            onGone={gone}
            onExpired={expired}
            onRecheck={recheck}
          />
        )}

        {open && open.share.kind === "terminal" && (
          <main className={styles.center}>
            <div className={styles.notice} data-testid="share-terminal-pending">
              <p className={styles.tag}>{t("shareViewer.terminal.tag")}</p>
              <h1 className={styles.h1}>{t("shareViewer.terminal.heading")}</h1>
              <p className={styles.muted}>{t("shareViewer.terminal.body", { product })}</p>
            </div>
          </main>
        )}
      </div>
    </>
  );
}
