/** One shared artifact repository, host side (#2347 P1–P3, mockup frame 3; #2709: Copy link for
 *  peers on the page, on each item and in Give access, `CopyPeerLink`): its storage against
 *  its quota, its items (kind, who added it: you, a session, or a paired instance that contributes,
 *  by the name you gave it, "· peer"), size, revision), Open (the item's latest revision, sandboxed
 *  like an artifact), "Add an artifact…", Remove item behind a confirm, Delete repository, and
 *  "Who has access": the paired instances that may read it or contribute (level, until when), Change
 *  level and End access behind a confirm, and "Give access…". The access half fails soft: with
 *  federation off or unreadable it is not drawn and the rest of the page still is. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ExternalLink, Plus, Trash2, UserPlus } from "lucide-react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { ARTIFACT_REPOS_PATH, hostedRepoItemPath } from "../lib/routes";
import { appUrl } from "../lib/appBase";
import type {
  ArtifactRepo as Repo,
  ArtifactRepoItem,
  ArtifactRepoItemPage,
} from "../types/artifacts";
import type { RepoAccessList, RepoGrant } from "../types/remoteRepos";
import { Callsign, Panel } from "../components/hud/Panel";
import { Loader } from "../components/hud/Loader";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { KindTag } from "../components/artifacts/ArtifactBits";
import { StoreGauge } from "../components/artifacts/StoreGauge";
import { AddArtifactDialog } from "../components/artifacts/RepoDialogs";
import { GiveAccessDialog } from "../components/artifacts/GiveAccessDialog";
import { CopyPeerLink } from "../components/artifacts/CopyPeerLink";
import { peerLinks } from "../components/artifacts/peerLinkModel";
import {
  accessGiven,
  dayLabel,
  levelLabel,
  longestNote,
  storageLeftLabel,
} from "../components/artifacts/remoteRepoModel";
import { nowSeconds } from "../lib/shareFormat";
import { usePeerNames } from "../components/artifacts/usePeerNames";
import { useArtifactNames } from "../components/artifacts/useArtifactNames";
import { ago, formatSize, revLabel } from "../components/artifacts/artifactModel";
import { addedByLabel, itemsLabel, storageLabel } from "../components/artifacts/repoModel";
import styles from "../components/artifacts/artifacts.module.css";

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : keep("artifactRepos.common.requestFailed");

type Translate = ReturnType<typeof useT>;

/** What a level change means, in the confirm: what the instance may do next, its storage, and the
 *  end date that stays (the server refuses, in words, when it does not fit the new level). */
function levelChangeNote(
  t: Translate,
  product: string,
  level: string,
  expiresAt: number,
  expiresIn: number | null,
  longest: string | null,
  repo: Repo,
): string {
  const until =
    expiresIn === null
      ? t("artifactRepos.repo.level.endStays", { day: dayLabel(expiresAt) })
      : longest
        ? t("artifactRepos.repo.level.endBecomesLongest", {
            longest,
            day: dayLabel(nowSeconds() + expiresIn),
          })
        : t("artifactRepos.repo.level.endBecomes", { day: dayLabel(nowSeconds() + expiresIn) });
  if (level === "contribute")
    return t("artifactRepos.repo.level.contribute", {
      product,
      left: storageLeftLabel(repo.bytes, repo.quota_bytes),
      until,
    });
  return t("artifactRepos.repo.level.read", {
    offers: t("artifactRepos.repo.level.offers"),
    until,
  });
}

/** A level change keeps the end date when it fits the new level's longest (the server's rule);
 *  when it does not, the new level's default is sent with it, and the confirm says so. */
function levelChangeExpiry(g: RepoGrant, level: string, access: RepoAccessList): number | null {
  const longest = access.max_expires_in_by_level[level];
  if (!longest || g.expires_at - nowSeconds() <= longest) return null;
  return Math.min(access.default_expires_in[level] ?? longest, longest);
}

type Confirm =
  | { kind: "remove"; item: ArtifactRepoItem; returnTo: HTMLElement | null }
  | { kind: "delete"; returnTo: HTMLElement | null }
  | { kind: "end"; grant: RepoGrant; returnTo: HTMLElement | null }
  | {
      kind: "level";
      grant: RepoGrant;
      level: string;
      /** Set when the current end date is past the new level's longest: a new one is sent. */
      expiresIn: number | null;
      returnTo: HTMLElement | null;
    };

export default function ArtifactRepo() {
  const t = useT();
  const brand = useBrand();
  const { repoId = "" } = useParams();
  const navigate = useNavigate();
  const [repo, setRepo] = useState<Repo | null>(null);
  const [page, setPage] = useState<ArtifactRepoItemPage | null>(null);
  const [error, setError] = useState<Said>("");
  const [missing, setMissing] = useState(false);
  const [status, setStatus] = useState<Said>("");
  const [adding, setAdding] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // Who may read it (#2347 P2); null = not read, or unreadable (federation off): not drawn.
  const [access, setAccess] = useState<RepoAccessList | null>(null);
  const [giving, setGiving] = useState<{ returnTo: HTMLElement | null } | null>(null);

  const loadAccess = useCallback(
    () =>
      Promise.resolve()
        .then(() => api.artifactRepoAccess(repoId))
        .then(setAccess, () => setAccess(null)),
    [repoId],
  );
  useEffect(() => {
    void loadAccess();
  }, [loadAccess]);

  const load = useCallback(
    () =>
      Promise.all([api.artifactRepo(repoId), api.artifactRepoItems(repoId)]).then(
        ([r, p]) => {
          setRepo(r);
          setPage(p);
          setError("");
        },
        (e: unknown) => {
          if (e instanceof ApiError && e.status === 404) setMissing(true);
          else setError(message(e));
        },
      ),
    [repoId],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const items = useMemo(() => page?.items ?? [], [page]);
  const names = useArtifactNames(
    useMemo(
      () =>
        items.flatMap((i) => (i.added_by.kind === "session" ? [i.added_by.session_key] : [])),
      [items],
    ),
  );
  // Items a paired instance contributed (#2347 P3) name it as this operator calls it.
  const peerName = usePeerNames(items.some((i) => i.added_by.kind === "peer"));

  const loadMore = async () => {
    if (!page?.next_cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await api.artifactRepoItems(repoId, page.next_cursor);
      setPage({ ...next, items: [...page.items, ...next.items] });
    } catch (e) {
      setStatus(message(e));
    } finally {
      setLoadingMore(false);
    }
  };

  const act = async () => {
    if (!confirm || busy || !repo) return;
    setBusy(true);
    try {
      if (confirm.kind === "remove") {
        await api.removeFromArtifactRepo(repo.id, confirm.item.id);
        setStatus(
          keep("artifactRepos.repo.removed", { title: confirm.item.title, repo: repo.name }),
        );
        setConfirm(null);
        await load();
      } else if (confirm.kind === "level") {
        // A level alone keeps the end date only when it fits the new level's longest; else the
        // server says so in words, shown below.
        const { grant } = await api.changeRepoAccess(confirm.grant.grant_id, {
          level: confirm.level,
          revision: confirm.grant.revision,
          ...(confirm.expiresIn === null ? {} : { expires_in: confirm.expiresIn }),
        });
        setStatus(
          accessGiven(
            grant.peer_name || confirm.grant.peer_name,
            grant.level,
            repo.name,
            grant.expires_at,
          ),
        );
        setConfirm(null);
        await loadAccess();
      } else if (confirm.kind === "end") {
        await api.endRepoAccess(confirm.grant.grant_id);
        setStatus(
          keep("artifactRepos.repo.ended", {
            who: confirm.grant.peer_name || keep("artifactRepos.model.thatInstance"),
            repo: repo.name,
          }),
        );
        setConfirm(null);
        await loadAccess();
      } else {
        await api.deleteArtifactRepo(repo.id);
        navigate(ARTIFACT_REPOS_PATH);
      }
    } catch (e) {
      setStatus(message(e));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };

  const back = (
    <Link className={styles.back} to={ARTIFACT_REPOS_PATH}>
      <ArrowLeft size={14} aria-hidden="true" />
      {t("artifactRepos.common.repositories")}
    </Link>
  );

  if (missing)
    return (
      <div className={styles.page} data-testid="artifact-repo-page">
        <div className={styles.wrap}>
          {back}
          <p className={styles.note} data-testid="repo-missing">
            {t("artifactRepos.repo.missing")}
          </p>
        </div>
      </div>
    );

  return (
    <div className={styles.page} data-testid="artifact-repo-page">
      <div className={styles.wrap}>
        {back}
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
        {!repo || !page ? (
          !error && (
            <Loader
              kind="acquire"
              label={t("artifactRepos.common.acquiringRepo")}
              testId="repo-loading"
            />
          )
        ) : (
          <>
            <div className={styles.dtop}>
              <div className={styles.dtitle}>
                <div className={styles.tagRow}>
                  <span className={styles.vis}>{t("artifactRepos.repo.hostedHere")}</span>
                  <span className={styles.meta}>{itemsLabel(repo.items)}</span>
                </div>
                <h1 className={styles.h2}>{repo.name}</h1>
                {repo.description && <p className={styles.whyLine}>{repo.description}</p>}
              </div>
              <div className={styles.dacts}>
                <button
                  type="button"
                  className={styles.primary}
                  data-testid="repo-add"
                  onClick={(e) => setAdding({ returnTo: e.currentTarget })}
                >
                  <Plus size={14} aria-hidden="true" />
                  {t("artifactRepos.repo.add")}
                </button>
                {access && (
                  <CopyPeerLink
                    links={peerLinks(access, repo.id)}
                    what="repository"
                    subject={repo.name}
                    className={styles.ghost}
                    testId="repo-copy-link"
                    onCopied={setStatus}
                  />
                )}
                <button
                  type="button"
                  className={styles.dangerBtn}
                  data-testid="repo-delete"
                  onClick={(e) => setConfirm({ kind: "delete", returnTo: e.currentTarget })}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {t("artifactRepos.repo.delete")}
                </button>
              </div>
            </div>
            <div className={styles.storage} data-testid="repo-storage">
              <span className={styles.lbl}>{t("artifactRepos.repo.storage")}</span>
              <StoreGauge
                bytes={repo.bytes}
                total={repo.quota_bytes}
                label={t("artifactRepos.repo.storageUsed")}
              />
              <span className={styles.storageText}>
                {storageLabel(repo.bytes, repo.quota_bytes)}
              </span>
            </div>
            {items.length === 0 ? (
              <Panel
                faceClassName={styles.face}
                tone="quiet"
                rail="none"
                className={styles.empty}
                data-testid="repo-empty"
              >
                <Callsign title={repo.name} value={t("artifactRepos.common.noItems")} />
                <p className={styles.note}>
                  {rich(t("artifactRepos.repo.empty", protect({ name: repo.name })), [
                    (s) => <b>{s}</b>,
                    (s) => <code className={styles.mono}>{s}</code>,
                  ])}
                </p>
              </Panel>
            ) : (
              <div
                className={styles.list}
                role="list"
                aria-label={t("artifactRepos.common.itemsIn", { repo: repo.name })}
              >
                <div className={`${styles.lhead} ${styles.itemGrid}`} aria-hidden="true">
                  <span>{t("artifactRepos.common.col.kind")}</span>
                  <span>{t("artifactRepos.common.col.item")}</span>
                  <span>{t("artifactRepos.common.col.addedBy")}</span>
                  <span>{t("artifactRepos.common.col.size")}</span>
                  <span>{t("artifactRepos.repo.col.rev")}</span>
                  <span />
                </div>
                {items.map((i) => {
                  const by = addedByLabel(
                    i.added_by,
                    i.added_by.kind === "session" ? names.session(i.added_by.session_key) : null,
                    i.added_by.kind === "peer" ? peerName(i.added_by.peer_id) : null,
                    brand.name,
                  );
                  return (
                    <div
                      key={i.id}
                      className={`${styles.row} ${styles.itemGrid}`}
                      role="listitem"
                      data-item={i.id}
                    >
                      <div className={styles.kindCol}>
                        <KindTag kind={i.kind} entry={i.entry} />
                      </div>
                      <div className={styles.main}>
                        <div className={styles.mtop}>
                          <KindTag kind={i.kind} entry={i.entry} />
                          <span className={styles.meta}>
                            <b>{revLabel(i.revision)}</b>
                            <span className={styles.dot}>{formatSize(i.bytes)}</span>
                            <span className={styles.dot}>{ago(i.updated_at)}</span>
                          </span>
                        </div>
                        <span className={styles.title} title={i.title}>
                          {i.title}
                        </span>
                        {i.why && (
                          <p className={styles.why} title={i.why}>
                            {i.why}
                          </p>
                        )}
                      </div>
                      <div className={styles.prov}>
                        <span className={styles.provTop}>
                          <b className={styles.byWho}>{by.who}</b>
                          <span className={styles.ell} title={by.how}>
                            · {by.how}
                          </span>
                        </span>
                      </div>
                      <div className={styles.num}>{formatSize(i.bytes)}</div>
                      <div className={styles.num}>
                        {revLabel(i.revision)}
                        <small>{ago(i.updated_at)}</small>
                      </div>
                      <div className={styles.acts}>
                        <a
                          className={styles.rowBtn}
                          href={appUrl(hostedRepoItemPath(i.id))}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={t("artifactRepos.common.openInNewTab", { title: i.title })}
                        >
                          <ExternalLink size={14} aria-hidden="true" />
                          {t("artifactRepos.common.open")}
                        </a>
                        <CopyPeerLink
                          links={peerLinks(access, repo.id, i.id)}
                          what="item"
                          subject={i.title}
                          hideWhenNone
                          testId="item-copy-link"
                          onCopied={setStatus}
                        />
                        <button
                          type="button"
                          className={styles.rowDanger}
                          aria-label={t("artifactRepos.repo.removeAria", {
                            title: i.title,
                            repo: repo.name,
                          })}
                          onClick={(e) =>
                            setConfirm({ kind: "remove", item: i, returnTo: e.currentTarget })
                          }
                        >
                          {t("artifactRepos.repo.remove")}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {page.next_cursor && (
              <div className={styles.more}>
                <button
                  type="button"
                  className={styles.ghost}
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                >
                  {loadingMore
                    ? t("app.loading")
                    : t("artifactRepos.repo.showMore", { left: String(page.total - items.length) })}
                </button>
              </div>
            )}
            {access && (
              <section
                className={styles.accessSection}
                aria-labelledby="repo-access-head"
                data-testid="repo-access"
              >
                <h2 className={styles.sh2} id="repo-access-head">
                  {t("artifactRepos.repo.access.head")}
                </h2>
                {access.grants.length === 0 ? (
                  <p className={styles.note} data-testid="repo-access-none">
                    {rich(
                      access.levels.includes("contribute")
                        ? t("artifactRepos.repo.access.noneContribute")
                        : t("artifactRepos.repo.access.noneRead"),
                      [(s) => <b>{s}</b>],
                    )}
                  </p>
                ) : (
                  <ul
                    className={styles.repoList}
                    aria-label={t("artifactRepos.repo.access.listAria", { repo: repo.name })}
                  >
                    {access.grants.map((g) => {
                      const other = access.levels.find((l) => l !== g.level);
                      return (
                      <li key={g.grant_id} className={styles.accessRow} data-grant={g.grant_id}>
                        <span className={styles.accessWho}>
                          {g.peer_name || t("artifactRepos.repo.access.unnamed")}
                        </span>
                        <span className={styles.vis} data-testid="repo-access-level">
                          {levelLabel(g.level)}
                        </span>
                        {other && (
                          <button
                            type="button"
                            className={styles.rowBtn}
                            aria-label={
                              g.peer_name
                                ? t("artifactRepos.repo.access.changeAria", {
                                    who: g.peer_name,
                                    level: levelLabel(other),
                                  })
                                : t("artifactRepos.repo.access.changeAriaUnnamed", {
                                    level: levelLabel(other),
                                  })
                            }
                            onClick={(e) =>
                              setConfirm({
                                kind: "level",
                                grant: g,
                                level: other,
                                expiresIn: levelChangeExpiry(g, other, access),
                                returnTo: e.currentTarget,
                              })
                            }
                          >
                            {t("artifactRepos.repo.access.change")}
                          </button>
                        )}
                        <button
                          type="button"
                          className={styles.rowBtn}
                          aria-label={
                            g.peer_name
                              ? t("artifactRepos.repo.access.endAria", { who: g.peer_name })
                              : t("artifactRepos.repo.access.endAriaUnnamed")
                          }
                          onClick={(e) =>
                            setConfirm({ kind: "end", grant: g, returnTo: e.currentTarget })
                          }
                        >
                          {t("artifactRepos.repo.access.end")}
                        </button>
                        <span className={styles.accessFacts}>
                          {t("artifactRepos.repo.access.until", { day: dayLabel(g.expires_at) })}
                        </span>
                      </li>
                      );
                    })}
                  </ul>
                )}
                <div className={styles.btnRow}>
                  <button
                    type="button"
                    className={styles.primary}
                    data-testid="repo-give-access"
                    onClick={(e) => setGiving({ returnTo: e.currentTarget })}
                  >
                    <UserPlus size={14} aria-hidden="true" />
                    {t("artifactRepos.repo.access.give")}
                  </button>
                </div>
              </section>
            )}
          </>
        )}
        <p className={styles.status} role="status">
          {said(t, status)}
        </p>
      </div>
      {adding && repo && (
        <AddArtifactDialog
          repo={repo}
          items={items}
          returnFocusTo={adding.returnTo}
          onClose={() => setAdding(null)}
          onAdded={(item) => {
            setAdding(null);
            setStatus(
              keep("artifactRepos.repo.added", {
                title: item.title,
                repo: repo.name,
                rev: revLabel(item.revision),
              }),
            );
            void load();
          }}
        />
      )}
      {giving && repo && access && (
        <GiveAccessDialog
          repo={repo}
          access={access}
          returnFocusTo={giving.returnTo}
          onClose={() => setGiving(null)}
          onGiven={(grant) => {
            setGiving(null);
            setStatus(accessGiven(grant.peer_name, grant.level, repo.name, grant.expires_at));
            void loadAccess();
          }}
          onCopied={setStatus}
        />
      )}
      {confirm && repo && (
        <ConfirmDialog
          tag={
            confirm.kind === "remove"
              ? t("artifactRepos.repo.confirm.removeTag")
              : confirm.kind === "end"
                ? t("artifactRepos.repo.access.end")
                : confirm.kind === "level"
                  ? t("artifactRepos.repo.access.change")
                  : t("artifactRepos.repo.confirm.deleteTag")
          }
          title={
            confirm.kind === "remove"
              ? t("artifactRepos.repo.confirm.removeTitle", {
                  title: confirm.item.title,
                  repo: repo.name,
                })
              : confirm.kind === "end"
                ? confirm.grant.peer_name
                  ? t("artifactRepos.repo.confirm.endTitle", {
                      who: confirm.grant.peer_name,
                      repo: repo.name,
                    })
                  : t("artifactRepos.repo.confirm.endTitleUnnamed", { repo: repo.name })
                : confirm.kind === "level"
                  ? confirm.grant.peer_name
                    ? t("artifactRepos.repo.confirm.levelTitle", {
                        who: confirm.grant.peer_name,
                        repo: repo.name,
                        level: levelLabel(confirm.level),
                      })
                    : t("artifactRepos.repo.confirm.levelTitleUnnamed", {
                        repo: repo.name,
                        level: levelLabel(confirm.level),
                      })
                  : t("artifactRepos.repo.confirm.deleteTitle", { repo: repo.name })
          }
          confirmLabel={
            confirm.kind === "remove"
              ? t("artifactRepos.repo.remove")
              : confirm.kind === "end"
                ? t("artifactRepos.repo.access.end")
                : confirm.kind === "level"
                  ? t("artifactRepos.repo.confirm.changeTo", { level: levelLabel(confirm.level) })
                  : t("artifactRepos.repo.confirm.delete")
          }
          danger={confirm.kind !== "level"}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void act()}
          returnFocusTo={confirm.returnTo}
          fallbackFocusSelector="[data-testid='artifact-repo-page'] h1"
          markers={{ dialog: { "data-testid": "repo-confirm" } }}
        >
          <p className={styles.note}>
            {confirm.kind === "remove"
              ? t("artifactRepos.repo.confirm.removeNote")
              : confirm.kind === "end"
                ? t("artifactRepos.repo.confirm.endNote")
                : confirm.kind === "level"
                  ? levelChangeNote(
                      t,
                      brand.name,
                      confirm.level,
                      confirm.grant.expires_at,
                      confirm.expiresIn,
                      access
                        ? longestNote(confirm.level, access.max_expires_in_by_level[confirm.level])
                        : null,
                      repo,
                    )
                  : t("artifactRepos.repo.confirm.deleteNote", { items: itemsLabel(repo.items) })}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
