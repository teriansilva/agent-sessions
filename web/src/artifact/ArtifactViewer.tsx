import { useEffect, useRef, useState, type ReactNode } from "react";
import { useBrand } from "../app/brand";
import { ago, formatWhen, nowSeconds } from "../lib/shareFormat";
import { useViewerT } from "../lib/i18n/useViewerT";
import { Atmosphere } from "../components/hud/Atmosphere";
import { Loader } from "../components/hud/Loader";
import { PublicBar } from "../components/public/PublicBar";
import styles from "../share/ShareViewer.module.css";
import ownCss from "./ArtifactViewer.module.css";
import {
  GoneError,
  LockedError,
  UnlockError,
  contentUrl,
  fetchMeta,
  fetchOwnMeta,
  ownContentUrl,
  ownTokenFromPath,
  publicIdFromPath,
  unlock,
  type ArtifactMeta,
} from "./publicArtifact";

type Phase =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "offline" }
  /** A password link (#2217): the server said only whether the page wears the header. */
  | { kind: "locked"; header: boolean; error: UnlockFailure | null; busy: boolean }
  /** `token` is a password link's unlock token, held in memory only. */
  | { kind: "open"; meta: ArtifactMeta; token?: string };

/** Why an unlock failed, read at render so the message follows the visitor's language. */
type UnlockFailure =
  | { kind: "offline" }
  | { kind: "paused" }
  | { kind: "wrong"; left: number | null };

/** The sandbox tokens the server's `CSP: sandbox` grants the content (routes/artifacts.py
 *  SANDBOX_CSP). NEVER `allow-same-origin`: the framed page is an opaque origin, so it reaches no
 *  cookie, no storage and no `/api` of this BattleLab, and it can't reach up into this page. The
 *  frame and the header are two locks; either alone keeps the page out. */
export const FRAME_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";

/** A publicly shared artifact (#2068): what someone opening `/artifacts/p/<id>/` sees. The
 *  BattleLab header (title, "Artifact" chip, when it last changed) above the artifact itself,
 *  framed from `~/` and filling the rest of the page. Collapsing the header gives it the whole
 *  viewport. The server serves this page for ANY id; the one `~meta` read decides, and every
 *  failure of it is the same "this link no longer works", exactly as the server makes a revoked,
 *  expired, unknown or disabled link indistinguishable.
 *
 *  A password link (#2217) shows its password card first, nothing of the artifact; the unlock
 *  answers an unlock token the frame's address carries. A link shared without the header is the
 *  artifact edge to edge, under its own title.
 *
 *  The operator's own view (#2270), `/artifacts/o/<view token>/` where a signed-in Open lands, is
 *  the same page: its `~meta` is authorised by the view token in the path, it ALWAYS wears the
 *  header (hiding it is a share option, and this is not a share), and it frames the artifact
 *  under that token. `actions` is that view's slot in the header, filled only by its own entry
 *  (`artifactOwn/main.tsx`: Share); a public link never draws it, whatever is passed. */
export function ArtifactViewer({
  actions,
}: {
  actions?: (meta: ArtifactMeta) => ReactNode;
} = {}) {
  const product = useBrand().name;
  const t = useViewerT();
  const id = publicIdFromPath(window.location.pathname);
  const own = id ? null : ownTokenFromPath(window.location.pathname);
  const [phase, setPhase] = useState<Phase>(
    id || own ? { kind: "loading" } : { kind: "unavailable" },
  );
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const unlocking = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!id && !own) return;
    const ctl = new AbortController();
    (id ? fetchMeta(id, ctl.signal) : fetchOwnMeta(own!, ctl.signal)).then(
      (meta) => setPhase({ kind: "open", meta }),
      (e: unknown) => {
        if (ctl.signal.aborted) return;
        if (e instanceof LockedError) {
          setPhase({
            kind: "locked",
            header: e.header,
            error: null,
            busy: false,
          });
          return;
        }
        setPhase(
          e instanceof GoneError
            ? { kind: "unavailable" }
            : { kind: "offline" },
        );
      },
    );
    return () => {
      ctl.abort();
      unlocking.current?.abort();
    };
  }, [id, own]);

  const submitPassword = async () => {
    if (!id || !password || phase.kind !== "locked" || phase.busy) return;
    const header = phase.header;
    setPhase({ kind: "locked", header, error: null, busy: true });
    const ctl = new AbortController();
    unlocking.current = ctl;
    try {
      const { meta, token } = await unlock(id, password, ctl.signal);
      setPassword("");
      setPhase({ kind: "open", meta, token });
    } catch (e) {
      if (ctl.signal.aborted) return;
      if (e instanceof GoneError) return setPhase({ kind: "unavailable" });
      let error: UnlockFailure = { kind: "offline" };
      if (e instanceof UnlockError) {
        error = e.paused ? { kind: "paused" } : { kind: "wrong", left: e.triesLeft };
      }
      setPhase({ kind: "locked", header, error, busy: false });
    }
  };

  const unlockMessage = (f: UnlockFailure): string =>
    f.kind === "offline"
      ? t("artifactViewer.error.offline", { product })
      : f.kind === "paused"
        ? t("artifactViewer.error.paused")
        : f.left !== null && f.left > 0
          ? t("artifactViewer.error.triesLeft", { count: f.left, n: String(f.left) })
          : t("artifactViewer.error.wrong");

  const open = phase.kind === "open" ? phase.meta : null;
  const fallbackTitle = own ? t("artifactViewer.title.own") : t("artifactViewer.title.shared");
  const title = open?.title || fallbackTitle;
  // Without the header (#2217) the page is the artifact's own: its title alone, no BattleLab bar,
  // no atmosphere. While the first read is in flight nothing is drawn, so a headerless link never
  // flashes a bar; a link that no longer works keeps it (it is BattleLab's own answer).
  const bare =
    phase.kind === "loading" ||
    (phase.kind === "open" && !phase.meta.header) ||
    (phase.kind === "locked" && !phase.header);
  useEffect(() => {
    if (phase.kind === "loading") return;
    document.title = open && !open.header ? title : `${title} · ${product}`;
  }, [title, open, phase.kind, product]);

  return (
    <>
      {!bare && <Atmosphere />}
      <div
        className={styles.page}
        data-testid="artifact-viewer"
        data-phase={phase.kind}
        data-header={bare ? "off" : "on"}
      >
        {!bare && (
          <PublicBar back={open?.back}>
            {open ? (
              <>
                <span className={styles.title}>{title}</span>
                <span className={styles.facts}>
                  <span className={`${styles.chip} ${styles.chipMode}`}>
                    {open.kind === "site" ? t("artifactViewer.chip.site") : t("artifactViewer.chip.file")}
                  </span>
                  {open.updated_at > 0 && (
                    <span
                      className={styles.chip}
                      title={formatWhen(open.updated_at)}
                    >
                      {t("artifactViewer.chip.updated", { ago: ago(open.updated_at, nowSeconds()).toUpperCase() })}
                    </span>
                  )}
                </span>
                {own && actions?.(open)}
              </>
            ) : (
              <span className={styles.sub}>{fallbackTitle}</span>
            )}
          </PublicBar>
        )}

        {phase.kind === "locked" && (
          <main className={styles.center}>
            <form
              className={styles.card}
              data-testid="artifact-password-gate"
              onSubmit={(e) => {
                e.preventDefault();
                void submitPassword();
              }}
            >
              <p className={styles.tag}>{t("artifactViewer.password.tag")}</p>
              <h1 className={styles.h1}>{t("artifactViewer.password.title")}</h1>
              <p className={styles.muted}>{t("artifactViewer.password.lead")}</p>
              <label className={styles.label} htmlFor="artifact-pw">
                {t("artifactViewer.password.label")}
              </label>
              <div className={styles.pwRow}>
                <input
                  id="artifact-pw"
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
                  {showPw ? t("artifactViewer.password.hide") : t("artifactViewer.password.show")}
                </button>
              </div>
              {phase.error && (
                <p className={styles.error} role="alert">
                  {unlockMessage(phase.error)}
                </p>
              )}
              <button
                type="submit"
                className={styles.primary}
                disabled={phase.busy || !password}
              >
                {phase.busy ? t("artifactViewer.password.opening") : t("artifactViewer.password.open")}
              </button>
            </form>
          </main>
        )}

        {phase.kind === "loading" && (
          <main className={styles.center}>
            <div className={styles.loading}>
              <Loader
                kind="radar"
                label={own ? t("artifactViewer.loading.own") : t("artifactViewer.loading.shared")}
              />
            </div>
          </main>
        )}

        {phase.kind === "unavailable" && (
          <main className={styles.center}>
            <div className={styles.notice} data-testid="artifact-unavailable">
              {own ? (
                <>
                  <p className={styles.tag}>{t("artifactViewer.expired.tag")}</p>
                  <h1 className={styles.h1}>{t("artifactViewer.expired.title")}</h1>
                  <p className={styles.muted}>
                    {t("artifactViewer.expired.body", { product })}
                  </p>
                </>
              ) : (
                <>
                  <p className={styles.tag}>{t("artifactViewer.unavailable.tag")}</p>
                  <h1 className={styles.h1}>{t("artifactViewer.unavailable.title")}</h1>
                  <p className={styles.muted}>
                    {t("artifactViewer.unavailable.body")}
                  </p>
                </>
              )}
            </div>
          </main>
        )}

        {phase.kind === "offline" && (
          <main className={styles.center}>
            <div className={styles.notice} data-testid="artifact-offline">
              <p className={styles.tag}>{t("artifactViewer.offline.tag")}</p>
              <h1 className={styles.h1}>{t("artifactViewer.offline.title", { product })}</h1>
              <p className={styles.muted}>{t("artifactViewer.offline.body")}</p>
            </div>
          </main>
        )}

        {open && (id || own) && (
          <main className={ownCss.main}>
            <iframe
              className={ownCss.frame}
              src={
                id
                  ? contentUrl(
                      id,
                      window.location.search,
                      window.location.hash,
                      phase.kind === "open" ? phase.token : undefined,
                    )
                  : ownContentUrl(
                      own!,
                      window.location.search,
                      window.location.hash,
                    )
              }
              sandbox={FRAME_SANDBOX}
              referrerPolicy="no-referrer"
              title={title}
              data-testid="artifact-frame"
            />
          </main>
        )}
      </div>
    </>
  );
}
