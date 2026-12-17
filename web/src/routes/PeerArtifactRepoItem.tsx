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

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error ? e.message : "The request failed. Try again.";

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
  const [view, setView] = useState<RemoteRepoItemView | null>(null);
  const [failure, setFailure] = useState<{ code: RemoteOpenCode; message: string } | null>(null);
  // The last open's answer when it was a finished copy: proof the latest revision is here.
  const [opened, setOpened] = useState<{ artifactId: string } | null>(null);
  const [error, setError] = useState("");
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

  const state = itemPageState(view, failure, opened);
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
      {view?.repo ? view.repo.name : "Repositories"}
    </Link>
  );

  if (invalid)
    return (
      <div className={styles.page} data-testid="peer-item-page">
        <div className={styles.wrap}>
          {back}
          <p className={styles.note} data-testid="peer-item-invalid">
            This is not a link to an item. Ask whoever sent it for the link again.
          </p>
        </div>
      </div>
    );

  const host = view?.peer_name || "the host";
  const repoName = view?.repo?.name ?? "";
  const item = view?.item ?? null;
  const title = item?.title ?? "An item shared with you";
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
      {opening ? "Trying…" : "Try again"}
    </button>
  );
  const allItems = view?.repo ? (
    <Link className={styles.ghost} to={peerRepoPath(peerId, repoId)}>
      All items in {repoName}
    </Link>
  ) : null;

  return (
    <div className={styles.page} data-testid="peer-item-page" data-state={state.kind}>
      <div className={styles.wrap}>
        {back}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        {!view ? (
          !error && <Loader kind="acquire" label="Acquiring the item" testId="peer-item-loading" />
        ) : !view.paired ? (
          <div className={styles.linkState}>
            <div className={styles.tagRow}>
              <span className={`${styles.fact} ${styles.factWarn}`}>Not paired</span>
            </div>
            <h1 className={styles.h2}>This link is from an instance you are not paired with</h1>
            <p className={styles.note} data-testid="peer-item-unpaired">
              It opens only on an instance that the repository's host shares it with. Nothing was
              fetched.
            </p>
            {view.kept && (
              <div className={styles.btnRow}>
                {openLink(view.kept.artifact_id, `Open your copy (${revLabel(view.kept.rev)})`)}
              </div>
            )}
          </div>
        ) : (
          <div className={styles.linkState}>
            <div className={styles.tagRow}>
              <span className={styles.vis}>{host}</span>
              {view.repo && (
                <span className={styles.vis} data-testid="peer-item-level">
                  {levelLabel(view.repo.level)} until {dayLabel(view.repo.expires_at)}
                </span>
              )}
              {!view.connected && (
                <span className={`${styles.fact} ${styles.factWarn}`}>Host offline</span>
              )}
              {state.kind === "ready" && state.rev !== null && (
                <span className={styles.fact}>Copied {revLabel(state.rev)}</span>
              )}
              {item && <KindTag kind={item.kind} />}
            </div>
            <h1 className={styles.h2}>
              {state.kind === "gone"
                ? `This item is no longer in ${repoName || "the repository"}`
                : state.kind === "no_access"
                  ? "This item can't be opened"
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
                <p className={styles.note}>
                  Copying it here first, then it opens sandboxed like your own artifacts.
                </p>
                {state.kind === "copying" && (
                  <>
                    <StoreGauge
                      bytes={state.done}
                      total={state.total}
                      label="Copy progress"
                    />
                    <span>
                      {state.total > 0
                        ? `${Math.floor((100 * state.done) / state.total)}% · ${formatSize(state.done)} of ${formatSize(state.total)}`
                        : "Reading the item…"}
                    </span>
                  </>
                )}
              </div>
            )}

            {state.kind === "ready" && (
              <div className={styles.btnRow} data-testid="peer-item-ready">
                {openLink(state.artifactId, "Open")}
                {allItems}
              </div>
            )}

            {state.kind === "kept" && (
              <>
                <p className={styles.note} data-testid="peer-item-kept">
                  Local copy from {dayLabel(state.copiedAt)} ({revLabel(state.rev)}); the host no
                  longer shares this, so newer revisions can't be fetched.
                </p>
                <div className={styles.btnRow}>{openLink(state.artifactId, "Open your copy")}</div>
              </>
            )}

            {state.kind === "no_access" && (
              <>
                <p className={styles.note} data-testid="peer-item-no-access">
                  You no longer have access to this repository, or it expired. Ask {host}'s
                  operator to give access again.
                </p>
                <div className={styles.btnRow}>{retry}</div>
              </>
            )}

            {state.kind === "gone" && (
              <>
                <p className={styles.note} data-testid="peer-item-gone">
                  The host removed it. Other items may still be there.
                </p>
                <div className={styles.btnRow}>{allItems}</div>
              </>
            )}

            {state.kind === "offline" && (
              <div className={styles.info} data-testid="peer-item-offline">
                <WifiOff size={16} aria-hidden="true" />
                <p>
                  <b>{host} is not connected</b>
                  {view.seen_at ? ` (last seen ${ago(view.seen_at)})` : ""}. The copy starts when
                  it is back; this page tries again by itself.
                </p>
                <div className={styles.btnRow}>
                  {retry}
                  {view.kept &&
                    openLink(view.kept.artifact_id, `Open your copy (${revLabel(view.kept.rev)})`, false)}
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
              <p>
                Files from another instance are untrusted. A copy opens sandboxed like your own
                artifacts, and nothing runs a copied file by itself.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
