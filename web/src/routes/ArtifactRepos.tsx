/** Library → Artifacts → REPOSITORIES (#2347 P1 + P2, mockup frames 1 and 6): the shared artifact
 *  repositories hosted on this BattleLab, each with its item count, its storage against its quota
 *  and how many paired instances may read it, and New repository; then the repositories paired
 *  instances give this BattleLab ("From paired instances"), each with its host, whether the host
 *  is connected (HOST OFFLINE + the time of the list shown otherwise), its items and until when.
 *  The peer half fails soft: with federation off or unreadable, the hosted half still renders. */
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus } from "lucide-react";

import { ApiError, api } from "../lib/api";
import { artifactRepoPath, peerRepoPath } from "../lib/routes";
import type { ArtifactRepoList } from "../types/artifacts";
import type { RemoteRepo, RepoGrant } from "../types/remoteRepos";
import { Callsign, Panel } from "../components/hud/Panel";
import { Loader } from "../components/hud/Loader";
import { ArtifactsViewTabs } from "../components/artifacts/ArtifactsViewTabs";
import { NewRepoDialog } from "../components/artifacts/RepoDialogs";
import { repoFacts } from "../components/artifacts/repoModel";
import {
  levelLabel,
  remoteFacts,
  sharedWithLabel,
} from "../components/artifacts/remoteRepoModel";
import styles from "../components/artifacts/artifacts.module.css";

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : "The request failed. Try again.";

export default function ArtifactRepos() {
  const navigate = useNavigate();
  const [list, setList] = useState<ArtifactRepoList | null>(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState<{ returnTo: HTMLElement | null } | null>(null);
  // The peer half (#2347 P2). null = not read (yet, or unreadable: federation off); either way the
  // hosted half renders without it.
  const [remote, setRemote] = useState<RemoteRepo[] | null>(null);
  const [grants, setGrants] = useState<RepoGrant[] | null>(null);

  const load = useCallback(
    () =>
      api.artifactRepos().then(
        (next) => {
          setList(next);
          setError("");
        },
        (e: unknown) => setError(message(e)),
      ),
    [],
  );
  useEffect(() => {
    void load();
    let live = true;
    // `Promise.resolve().then` so a missing or throwing call is a rejection, never a crash.
    Promise.resolve()
      .then(() => api.remoteRepos())
      .then(
        (r) => live && setRemote(Array.isArray(r?.repositories) ? r.repositories : null),
        () => live && setRemote(null),
      );
    Promise.resolve()
      .then(() => api.repoAccess())
      .then(
        (r) => live && setGrants(Array.isArray(r?.grants) ? r.grants : null),
        () => live && setGrants(null),
      );
    return () => {
      live = false;
    };
  }, [load]);

  const repos = list?.repositories ?? [];
  const fromPeers = remote ?? [];
  const sharedWith = (repoId: string) =>
    new Set((grants ?? []).filter((g) => g.repo_id === repoId).map((g) => g.peer_id)).size;
  const openNew = (e: { currentTarget: HTMLElement }) =>
    setCreating({ returnTo: e.currentTarget });
  const newButton = (
    <button
      type="button"
      className={styles.primary}
      onClick={openNew}
      data-testid="repo-new"
    >
      <Plus size={14} aria-hidden="true" />
      New repository
    </button>
  );

  return (
    <div className={styles.page} data-testid="artifact-repos-page">
      <div className={styles.wrap}>
        <div>
          <p className={styles.kicker}>
            <span className="nj-notch" aria-hidden="true" />
            Library <span aria-hidden="true">//</span> <b>Artifacts</b>
          </p>
          <h1 className={styles.h1}>Artifacts</h1>
        </div>
        <ArtifactsViewTabs value="repos" />
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        {list === null && !error ? (
          <Loader kind="acquire" label="Acquiring repositories" testId="repos-loading" />
        ) : list && repos.length === 0 && fromPeers.length === 0 ? (
          <Panel
            faceClassName={styles.face}
            tone="quiet"
            rail="none"
            className={styles.empty}
            data-testid="repos-none"
          >
            <Callsign title="Repositories" value="none yet" />
            <h3>Nothing yet</h3>
            <p className={styles.note}>
              No repositories here yet. Create one to keep files that several BattleLabs use:
              add your artifacts to it, or let an agent publish into it by name. Paired instances
              can also give you access to theirs (Settings → Peers).
            </p>
            <div className={styles.btnRow}>{newButton}</div>
          </Panel>
        ) : list ? (
          <>
            <div className={styles.headRow}>
              <p className={styles.lede}>
                Named collections of artifacts: the ones hosted here, and the ones paired
                instances gave you. Each item is a frozen revision; adding an artifact copies no
                bytes.
              </p>
              {newButton}
            </div>
            <h2 className={styles.sh2}>Hosted on this BattleLab</h2>
            {repos.length === 0 ? (
              <p className={styles.note} data-testid="repos-none-hosted">
                None yet. <b>New repository</b> makes one.
              </p>
            ) : (
              <ul className={styles.repoList} aria-label="Repositories hosted here">
                {repos.map((r) => (
                  <li key={r.id} className={styles.repoRow} data-repo={r.id}>
                    <Link className={styles.repoName} to={artifactRepoPath(r.id)}>
                      {r.name}
                    </Link>
                    <span className={styles.vis}>Host</span>
                    <span className={styles.repoFacts}>
                      {repoFacts(r)}
                      {grants ? ` · ${sharedWithLabel(sharedWith(r.id))}` : ""}
                    </span>
                    {r.description && <p className={styles.why}>{r.description}</p>}
                  </li>
                ))}
              </ul>
            )}
            {fromPeers.length > 0 && (
              <>
                <h2 className={styles.sh2}>From paired instances</h2>
                <ul
                  className={styles.repoList}
                  aria-label="Repositories from paired instances"
                  data-testid="repos-from-peers"
                >
                  {fromPeers.map((r) => (
                    <li
                      key={`${r.peer_id}/${r.repo_id}`}
                      className={`${styles.repoRow} ${r.connected ? "" : styles.repoOff}`.trim()}
                      data-remote-repo={r.repo_id}
                      data-peer={r.peer_id}
                    >
                      <Link className={styles.repoName} to={peerRepoPath(r.peer_id, r.repo_id)}>
                        {r.name}
                      </Link>
                      <span className={styles.vis}>{levelLabel(r.level)}</span>
                      {!r.connected && (
                        <span className={`${styles.fact} ${styles.factWarn}`}>Host offline</span>
                      )}
                      <span className={styles.repoFacts}>{remoteFacts(r)}</span>
                      {r.description && <p className={styles.why}>{r.description}</p>}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        ) : null}
      </div>
      {creating && (
        <NewRepoDialog
          returnFocusTo={creating.returnTo}
          onClose={() => setCreating(null)}
          onCreated={(repo) => {
            setCreating(null);
            navigate(artifactRepoPath(repo.id));
          }}
        />
      )}
    </div>
  );
}
