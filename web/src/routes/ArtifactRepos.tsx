/** Library → Artifacts → REPOSITORIES (#2347 P1 + P2, mockup frames 1 and 6): the shared artifact
 *  repositories hosted on this BattleLab, each with its item count, its storage against its quota
 *  and how many paired instances may read it, and New repository; then the repositories paired
 *  instances give this BattleLab ("From paired instances"), each with its host, whether the host
 *  is connected (HOST OFFLINE + the time of the list shown otherwise), its items and until when.
 *  The peer half fails soft: with federation off or unreadable, the hosted half still renders. */
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus } from "lucide-react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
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

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : keep("artifactRepos.common.requestFailed");

export default function ArtifactRepos() {
  const t = useT();
  const brand = useBrand();
  const navigate = useNavigate();
  const [list, setList] = useState<ArtifactRepoList | null>(null);
  const [error, setError] = useState<Said>("");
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
      {t("artifactRepos.repos.new")}
    </button>
  );

  return (
    <div className={styles.page} data-testid="artifact-repos-page">
      <div className={styles.wrap}>
        <div>
          <p className={styles.kicker}>
            <span className="nj-notch" aria-hidden="true" />
            {t("shell.nav.library")} <span aria-hidden="true">//</span>{" "}
            <b>{t("shell.nav.artifacts")}</b>
          </p>
          <h1 className={styles.h1}>{t("shell.nav.artifacts")}</h1>
        </div>
        <ArtifactsViewTabs value="repos" />
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
        {list === null && !error ? (
          <Loader kind="acquire" label={t("artifactRepos.repos.loading")} testId="repos-loading" />
        ) : list && repos.length === 0 && fromPeers.length === 0 ? (
          <Panel
            faceClassName={styles.face}
            tone="quiet"
            rail="none"
            className={styles.empty}
            data-testid="repos-none"
          >
            <Callsign
              title={t("artifactRepos.common.repositories")}
              value={t("artifactRepos.repos.noneYet")}
            />
            <h3>{t("artifactRepos.repos.nothingYet")}</h3>
            <p className={styles.note}>
              {t("artifactRepos.repos.emptyNote", { product: brand.name })}
            </p>
            <div className={styles.btnRow}>{newButton}</div>
          </Panel>
        ) : list ? (
          <>
            <div className={styles.headRow}>
              <p className={styles.lede}>{t("artifactRepos.repos.lede")}</p>
              {newButton}
            </div>
            <h2 className={styles.sh2}>
              {t("artifactRepos.repos.hostedHere", { product: brand.name })}
            </h2>
            {repos.length === 0 ? (
              <p className={styles.note} data-testid="repos-none-hosted">
                {rich(t("artifactRepos.repos.noneHosted"), [(s) => <b>{s}</b>])}
              </p>
            ) : (
              <ul className={styles.repoList} aria-label={t("artifactRepos.repos.hostedAria")}>
                {repos.map((r) => (
                  <li key={r.id} className={styles.repoRow} data-repo={r.id}>
                    <Link className={styles.repoName} to={artifactRepoPath(r.id)}>
                      {r.name}
                    </Link>
                    <span className={styles.vis}>{t("artifactRepos.repos.host")}</span>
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
                <h2 className={styles.sh2}>{t("artifactRepos.repos.fromPeers")}</h2>
                <ul
                  className={styles.repoList}
                  aria-label={t("artifactRepos.repos.fromPeersAria")}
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
                        <span className={`${styles.fact} ${styles.factWarn}`}>
                          {t("artifactRepos.common.hostOffline")}
                        </span>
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
