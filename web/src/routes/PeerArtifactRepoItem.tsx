/** One item of a repository a paired instance shares, opened from a link (#2709, mockup R0–R7).
 *  The address is `peerRepoItemPath(host, repo, item)`: the host copies it with its own federation
 *  fingerprint, which is the id this BattleLab files it under. The link carries no authority: the
 *  page needs the operator's sign-in (a signed-out open goes to the sign-in page and comes back to
 *  this exact path), and the host's grant decides what it may read.
 *
 *  The page reads this BattleLab's own state (`GET …/items/{item}`, never the host), then starts
 *  the open itself, once, through the existing CSRF-protected `POST …/open`: the server looks the
 *  item up on the host when its mirror does not hold it yet (one repository, only as far as the
 *  item), and copies it. Reloading or opening the link again finds the same copy. While the copy
 *  runs the page reads again every 1.5 s; with the host offline every 5 s, and tries again when it
 *  is back. States: copying, ready (Open), no access ("you no longer have access, or it expired"),
 *  deleted, not paired, host offline, and a local copy kept after the host stopped sharing it. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, ExternalLink, RotateCw, TriangleAlert, WifiOff } from "lucide-react";

import { ApiError, api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { appUrl } from "../lib/appBase";
import { ARTIFACT_REPOS_PATH, hostedArtifactPath, peerRepoPath } from "../lib/routes";
import type { RemoteOpenCode, RemoteRepoItemView } from "../types/remoteRepos";
import { Loader } from "../components/hud/Loader";
import { KindTag } from "../components/artifacts/ArtifactBits";
import { StoreGauge } from "../components/artifacts/StoreGauge";
import { ago, formatSize, revLabel } from "../components/artifacts/artifactModel";
import { dayLabel, levelLabel } from "../components/artifacts/remoteRepoModel";
import { itemPageState, pollMs } from "../components/artifacts/peerLinkModel";
import styles from "../components/artifacts/artifacts.module.css";

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : keep("artifactRepos.common.requestFailed");

const codeOf = (e: unknown): RemoteOpenCode =>
  e instanceof ApiError && typeof (e.record as { code?: unknown })?.code === "string"
    ? ((e.record as { code: string }).code as RemoteOpenCode)
    : "unavailable";

export default function PeerArtifactRepoItem() {
  const { peerId = "", repoId = "", itemId = "" } = useParams();
  return (
    <ItemPage key={`${peerId}/${repoId}/${itemId}`} peerId={peerId} repoId={repoId} itemId={itemId} />
  );
}

function ItemPage({ peerId, repoId, itemId }: { peerId: string; repoId: string; itemId: string }) {
  const t = useT();
  const [view, setView] = useState<RemoteRepoItemView | null>(null);
  const [failure, setFailure] = useState<{ code: RemoteOpenCode; message: Said } | null>(null);
  // The last open's answer when it was a finished copy: proof the latest revision is here.
  const [opened, setOpened] = useState<{ artifactId: string } | null>(null);
  const [error, setError] = useState<Said>("");
  const [invalid, setInvalid] = useState(false);
  const [opening, setOpening] = useState(false);
  // Bumped by every read, failed or not: the poll re-arms on it.
  const [reads, setReads] = useState(0);
  const started = useRef(false);

  const load = useCallback(
    () =>
      Promise.resolve()
        .then(() => api.remoteRepoItem(peerId, repoId, itemId))
        .then(
          (next) => {
            setView(next);
            setError("");
          },
          (e: unknown) => {
            if (e instanceof ApiError && e.status === 404) setInvalid(true);
            else setError(message(e));
          },
        )
        .finally(() => setReads((n) => n + 1)),
    [peerId, repoId, itemId],
  );

  // Deferred a microtask (like `load`): the effects below start it, and never set state inline.
  const open = useCallback(
    () =>
      Promise.resolve().then(async () => {
        setOpening(true);
        setFailure(null);
        try {
          const answer = await api.openRemoteRepoItem(peerId, repoId, itemId);
          setOpened(answer.state === "done" ? { artifactId: answer.artifact_id } : null);
        } catch (e) {
          setOpened(null);
          setFailure({ code: codeOf(e), message: message(e) });
        } finally {
          setOpening(false);
          await load();
        }
      }),
    [peerId, repoId, itemId, load],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // The open starts once, after the first read, unless the item is already here or copying.
  useEffect(() => {
    if (!view || started.current) return;
    started.current = true;
    if (view.paired && !view.item?.here && view.copy?.state !== "copying") void open();
  }, [view, open]);

  const state = itemPageState(
    view,
    failure && { code: failure.code, message: said(t, failure.message) },
    opened,
  );
  const hostBack = state.kind === "offline" && !!view?.connected;
  useEffect(() => {
    if (hostBack && !opening) void open();
  }, [hostBack, opening, open]);

  useEffect(() => {
    const ms = pollMs(state);
    if (ms === null || opening || invalid || !started.current) return;
    const t = window.setTimeout(() => void load(), ms);
    return () => window.clearTimeout(t);
    // `state.kind` and `reads` re-arm it; the state object is new every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.kind, reads, opening, invalid, load]);

  const back = (
    <Link
      className={styles.back}
      to={view?.repo ? peerRepoPath(peerId, repoId) : ARTIFACT_REPOS_PATH}
    >
      <ArrowLeft size={14} aria-hidden="true" />
      {view?.repo ? view.repo.name : t("artifactRepos.common.repositories")}
    </Link>
  );

  if (invalid)
    return (
      <div className={styles.page} data-testid="peer-item-page">
        <div className={styles.wrap}>
          {back}
          <p className={styles.note} data-testid="peer-item-invalid">
            {t("artifactRepos.peerItem.invalid")}
          </p>
        </div>
      </div>
    );

  const host = view?.peer_name || t("artifactRepos.common.theHost");
  const repoName = view?.repo?.name ?? "";
  const item = view?.item ?? null;
  const title = item?.title ?? t("artifactRepos.peerItem.untitled");
  const openLink = (artifactId: string, label: string, primary = true) => (
    <a
      className={primary ? styles.primary : styles.ghost}
      href={appUrl(hostedArtifactPath(artifactId))}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="peer-item-open"
    >
      <ExternalLink size={14} aria-hidden="true" />
      {label}
    </a>
  );
  const retry = (
    <button
      type="button"
      className={styles.ghost}
      disabled={opening}
      data-testid="peer-item-retry"
      onClick={() => void open()}
    >
      <RotateCw size={14} aria-hidden="true" />
      {opening ? t("artifactRepos.peerItem.trying") : t("artifactRepos.common.tryAgain")}
    </button>
  );
  const allItems = view?.repo ? (
    <Link className={styles.ghost} to={peerRepoPath(peerId, repoId)}>
      {t("artifactRepos.peerItem.allItems", { repo: repoName })}
    </Link>
  ) : null;

  return (
    <div className={styles.page} data-testid="peer-item-page" data-state={state.kind}>
      <div className={styles.wrap}>
        {back}
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
        {!view ? (
          !error && (
            <Loader
              kind="acquire"
              label={t("artifactRepos.peerItem.loading")}
              testId="peer-item-loading"
            />
          )
        ) : !view.paired ? (
          <div className={styles.linkState}>
            <div className={styles.tagRow}>
              <span className={`${styles.fact} ${styles.factWarn}`}>
                {t("artifactRepos.peerItem.notPaired")}
              </span>
            </div>
            <h1 className={styles.h2}>{t("artifactRepos.peerItem.unpairedTitle")}</h1>
            <p className={styles.note} data-testid="peer-item-unpaired">
              {t("artifactRepos.peerItem.unpairedNote")}
            </p>
            {view.kept && (
              <div className={styles.btnRow}>
                {openLink(
                  view.kept.artifact_id,
                  t("artifactRepos.peerItem.openCopyRev", { rev: revLabel(view.kept.rev) }),
                )}
              </div>
            )}
          </div>
        ) : (
          <div className={styles.linkState}>
            <div className={styles.tagRow}>
              <span className={styles.vis}>{host}</span>
              {view.repo && (
                <span className={styles.vis} data-testid="peer-item-level">
                  {t("artifactRepos.peerItem.levelUntil", {
                    level: levelLabel(view.repo.level),
                    day: dayLabel(view.repo.expires_at),
                  })}
                </span>
              )}
              {!view.connected && (
                <span className={`${styles.fact} ${styles.factWarn}`}>
                  {t("artifactRepos.common.hostOffline")}
                </span>
              )}
              {state.kind === "ready" && state.rev !== null && (
                <span className={styles.fact}>
                  {t("artifactRepos.peerItem.copied", { rev: revLabel(state.rev) })}
                </span>
              )}
              {item && <KindTag kind={item.kind} />}
            </div>
            <h1 className={styles.h2}>
              {state.kind === "gone"
                ? repoName
                  ? t("artifactRepos.peerItem.gone", { repo: repoName })
                  : t("artifactRepos.peerItem.goneUnnamed")
                : state.kind === "no_access"
                  ? t("artifactRepos.peerItem.noAccessTitle")
                  : title}
            </h1>
            {item && state.kind !== "gone" && state.kind !== "no_access" && (
              <p className={styles.whyLine}>
                {item.why ? `${item.why} · ` : ""}
                {formatSize(item.bytes)} · {ago(item.updated_at)}
              </p>
            )}

            {(state.kind === "loading" || state.kind === "copying") && (
              <div className={styles.linkProgress} data-testid="peer-item-copying">
                <p className={styles.note}>{t("artifactRepos.peerItem.copyingNote")}</p>
                {state.kind === "copying" && (
                  <>
                    <StoreGauge
                      bytes={state.done}
                      total={state.total}
                      label={t("artifactRepos.peerItem.progressLabel")}
                    />
                    <span>
                      {state.total > 0
                        ? t("artifactRepos.peerItem.progress", {
                            percent: String(Math.floor((100 * state.done) / state.total)),
                            done: formatSize(state.done),
                            total: formatSize(state.total),
                          })
                        : t("artifactRepos.peerItem.reading")}
                    </span>
                  </>
                )}
              </div>
            )}

            {state.kind === "ready" && (
              <div className={styles.btnRow} data-testid="peer-item-ready">
                {openLink(state.artifactId, t("artifactRepos.common.open"))}
                {allItems}
              </div>
            )}

            {state.kind === "kept" && (
              <>
                <p className={styles.note} data-testid="peer-item-kept">
                  {t("artifactRepos.peerItem.kept", {
                    day: dayLabel(state.copiedAt),
                    rev: revLabel(state.rev),
                  })}
                </p>
                <div className={styles.btnRow}>
                  {openLink(state.artifactId, t("artifactRepos.peerItem.openCopy"))}
                </div>
              </>
            )}

            {state.kind === "no_access" && (
              <>
                <p className={styles.note} data-testid="peer-item-no-access">
                  {view.peer_name
                    ? t("artifactRepos.peerItem.noAccess", { host: view.peer_name })
                    : t("artifactRepos.peerItem.noAccessUnnamed")}
                </p>
                <div className={styles.btnRow}>{retry}</div>
              </>
            )}

            {state.kind === "gone" && (
              <>
                <p className={styles.note} data-testid="peer-item-gone">
                  {t("artifactRepos.peerItem.goneNote")}
                </p>
                <div className={styles.btnRow}>{allItems}</div>
              </>
            )}

            {state.kind === "offline" && (
              <div className={styles.info} data-testid="peer-item-offline">
                <WifiOff size={16} aria-hidden="true" />
                <p>
                  {rich(
                    view.seen_at
                      ? t("artifactRepos.peerItem.offlineSeen", protect({ host, ago: ago(view.seen_at) }))
                      : t("artifactRepos.peerItem.offline", protect({ host })),
                    [(s) => <b>{s}</b>],
                  )}
                </p>
                <div className={styles.btnRow}>
                  {retry}
                  {view.kept &&
                    openLink(
                      view.kept.artifact_id,
                      t("artifactRepos.peerItem.openCopyRev", { rev: revLabel(view.kept.rev) }),
                      false,
                    )}
                </div>
              </div>
            )}

            {state.kind === "failed" && (
              <>
                <p className={styles.copyFailed} data-testid="peer-item-failed">
                  {state.message}
                </p>
                <div className={styles.btnRow}>{retry}</div>
              </>
            )}

            <div className={styles.warn}>
              <TriangleAlert size={16} aria-hidden="true" />
              <p>{t("artifactRepos.peerItem.untrusted")}</p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
