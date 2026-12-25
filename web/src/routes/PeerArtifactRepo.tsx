/** A repository a paired instance gives this BattleLab, receiver side (#2347 P2 + P3, mockup
 *  frames 4 and 6): who hosts it and until when this BattleLab may read it (or add to it), its
 *  items (kind, who added it, size) and, per item, HERE: its latest revision copied here
 *  (`copied r12`), a copy in flight (`copying 62%`, polled), or COPY FAILED with the server's words
 *  and Try again. Opening an item copies it here first; once copied, Open shows that copy sandboxed
 *  like any artifact of yours. With the host offline the page shows the list last read from it, and
 *  says from when.
 *
 *  With Contribute access, "Add one of my artifacts…" offers one of this BattleLab's own artifacts
 *  (`OfferArtifactDialog`), and "Your offers" lists what the host reported for each: sending,
 *  receiving, checking, then added (the item and its revision) or refused with the server's words.
 *  The page reads the offers again every 2 s while one is on its way, and the items once one is
 *  added (a few times: the host's list reaches this BattleLab's mirror a moment later). */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  ArrowLeft,
  Download,
  ExternalLink,
  Plus,
  RotateCw,
  TriangleAlert,
  WifiOff,
} from "lucide-react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { ARTIFACT_REPOS_PATH, hostedArtifactPath } from "../lib/routes";
import { appUrl } from "../lib/appBase";
import type { RemoteRepoDetail, RemoteRepoItem, RepoOffer } from "../types/remoteRepos";
import { Callsign, Panel } from "../components/hud/Panel";
import { Loader } from "../components/hud/Loader";
import { KindTag } from "../components/artifacts/ArtifactBits";
import { ago, formatSize, revLabel } from "../components/artifacts/artifactModel";
import { itemsLabel } from "../components/artifacts/repoModel";
import { OfferArtifactDialog } from "../components/artifacts/RepoDialogs";
import {
  anyCopying,
  anyOfferOpen,
  dayLabel,
  hereState,
  levelLabel,
  offerOutcome,
  offerStateLabel,
  remoteAddedBy,
  seenLabel,
  type HereState,
} from "../components/artifacts/remoteRepoModel";
import { nowSeconds } from "../lib/shareFormat";
import styles from "../components/artifacts/artifacts.module.css";

/** How often the page reads again while an item is copying. */
const COPY_POLL_MS = 1500;
/** The first read after the page opens: a view older than the server's 10 s refreshes from the
 *  host in the background and answers with the list it had, so read once more shortly after. */
const FIRST_FOLLOW_UP_MS = 2000;
/** At rest, while the page is visible: the server reads the host at most every 10 s anyway. */
const IDLE_POLL_MS = 10_000;
/** How often the page reads the offers again while one is on its way (#2347 P3). */
const OFFER_POLL_MS = 2000;
/** Reads of the items after an offer is added: the host's new list reaches the mirror shortly. */
const AFTER_ADDED_READS = 3;

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : keep("artifactRepos.common.requestFailed");

function HereCell({ here }: { here: HereState }) {
  if (here.kind === "failed")
    return <span className={`${styles.fact} ${styles.factWarn}`}>{here.label}</span>;
  return <span className={styles.hereText}>{here.label}</span>;
}

/** One page per repository: keyed by peer and repository, so moving from one repository to
 *  another (the route is reused) starts from nothing, and a late answer for the previous one
 *  lands on a page that is gone. */
export default function PeerArtifactRepo() {
  const { peerId = "", repoId = "" } = useParams();
  return <PeerRepoPage key={`${peerId}/${repoId}`} peerId={peerId} repoId={repoId} />;
}

function PeerRepoPage({ peerId, repoId }: { peerId: string; repoId: string }) {
  const t = useT();
  const brand = useBrand();
  const [repo, setRepo] = useState<RemoteRepoDetail | null>(null);
  const [error, setError] = useState<Said>("");
  const [missing, setMissing] = useState(false);
  const [status, setStatus] = useState<Said>("");
  const [opening, setOpening] = useState<string | null>(null);
  // Bumped by every read, failed or not: the copy poll re-arms on it, so one failed read
  // never leaves the page showing "copying" until a manual reload.
  const [reads, setReads] = useState(0);
  // Items whose Open answered "copying", until a successful read shows them copying or settled:
  // a read that fails right after Open must not leave the page believing nothing is running.
  const [started, setStarted] = useState<ReadonlySet<string>>(() => new Set());
  // This BattleLab's offers to the repository (#2347 P3); null = not read, or unreadable.
  const [offers, setOffers] = useState<RepoOffer[] | null>(null);
  const [offering, setOffering] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [afterAdded, setAfterAdded] = useState(0);
  const storedSeen = useRef<Set<string> | null>(null);
  // Bumped by every offers read, failed or not: the offers poll re-arms on it.
  const [offerReads, setOfferReads] = useState(0);

  const load = useCallback(
    () =>
      api
        .remoteRepo(peerId, repoId)
        .then(
          (next) => {
            setRepo(next);
            setError("");
            setMissing(false);
            setStarted((prev) => (prev.size ? new Set<string>() : prev));
          },
          (e: unknown) => {
            if (e instanceof ApiError && e.status === 404) setMissing(true);
            else setError(message(e));
          },
        )
        .finally(() => setReads((n) => n + 1)),
    [peerId, repoId],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const loadOffers = useCallback(
    () =>
      Promise.resolve()
        .then(() => api.remoteRepoOffers(peerId, repoId))
        .then(
          ({ offers: next }) => {
            setOffers(next);
            // An offer just added: its item appears in the host's list, read it again.
            const stored = new Set(next.filter((o) => o.state === "stored").map((o) => o.client_key));
            const before = storedSeen.current;
            storedSeen.current = stored;
            if (before && [...stored].some((k) => !before.has(k))) {
              setAfterAdded(AFTER_ADDED_READS);
              void load();
            }
          },
          () => undefined,
        )
        .finally(() => setOfferReads((n) => n + 1)),
    [peerId, repoId, load],
  );
  useEffect(() => {
    void loadOffers();
  }, [loadOffers]);

  const offersOpen = offers ? anyOfferOpen(offers) : false;
  useEffect(() => {
    if (!offersOpen) return;
    const t = window.setTimeout(() => void loadOffers(), OFFER_POLL_MS);
    return () => window.clearTimeout(t);
  }, [offersOpen, offerReads, loadOffers]);
  useEffect(() => {
    if (afterAdded <= 0) return;
    const t = window.setTimeout(() => {
      setAfterAdded((n) => n - 1);
      void load();
    }, OFFER_POLL_MS);
    return () => window.clearTimeout(t);
  }, [afterAdded, load]);

  // While any item is copying, read again: the copy's progress, then its `here`.
  const copying = started.size > 0 || (repo ? anyCopying(repo.items) : false);
  // At rest, read again too (bounded): the server's background refresh from the host lands in a
  // LATER read, so an empty or stale list fills in without a reload. Never while hidden.
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const seen = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  useEffect(() => {
    if (missing || reads === 0 || (!copying && !visible)) return;
    const wait = copying ? COPY_POLL_MS : reads === 1 ? FIRST_FOLLOW_UP_MS : IDLE_POLL_MS;
    const t = window.setTimeout(() => void load(), wait);
    return () => window.clearTimeout(t);
  }, [copying, reads, load, visible, missing]);

  const open = async (item: RemoteRepoItem) => {
    if (opening) return;
    setOpening(item.item_id);
    setStatus("");
    try {
      const answer = await api.openRemoteRepoItem(peerId, repoId, item.item_id);
      if (answer.state === "done")
        setStatus(keep("artifactRepos.peerRepo.copiedHere", { title: item.title }));
      else if (answer.state === "copying") {
        setStatus(keep("artifactRepos.peerRepo.copyingHere", { title: item.title }));
        setStarted((prev) => new Set(prev).add(item.item_id));
      }
      await load();
    } catch (e) {
      setStatus(message(e));
    } finally {
      setOpening(null);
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
      <div className={styles.page} data-testid="peer-repo-page">
        <div className={styles.wrap}>
          {back}
          <p className={styles.note} data-testid="peer-repo-missing">
            {t("artifactRepos.peerRepo.missing", { product: brand.name })}
          </p>
        </div>
      </div>
    );

  const host = repo?.peer_name || t("artifactRepos.common.aPairedInstance");
  const canAdd = !!repo && repo.level === "contribute" && repo.expires_at > nowSeconds();
  return (
    <div className={styles.page} data-testid="peer-repo-page">
      <div className={styles.wrap}>
        {back}
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
        {!repo ? (
          !error && (
            <Loader
              kind="acquire"
              label={t("artifactRepos.common.acquiringRepo")}
              testId="peer-repo-loading"
            />
          )
        ) : (
          <>
            <div className={styles.dtop}>
              <div className={styles.dtitle}>
                <div className={styles.tagRow}>
                  <span className={styles.vis}>{host}</span>
                  <span className={styles.vis}>{levelLabel(repo.level)}</span>
                  {!repo.connected && (
                    <span className={`${styles.fact} ${styles.factWarn}`}>
                      {t("artifactRepos.common.hostOffline")}
                    </span>
                  )}
                  <span className={styles.meta}>{itemsLabel(repo.items.length)}</span>
                </div>
                <h1 className={styles.h2}>{repo.name}</h1>
                {repo.description && <p className={styles.whyLine}>{repo.description}</p>}
              </div>
              {canAdd && (
                <div className={styles.dacts}>
                  <button
                    type="button"
                    className={styles.primary}
                    data-testid="peer-repo-offer"
                    onClick={(e) => setOffering({ returnTo: e.currentTarget })}
                  >
                    <Plus size={14} aria-hidden="true" />
                    {t("artifactRepos.peerRepo.offer")}
                  </button>
                </div>
              )}
            </div>
            <p className={styles.note} data-testid="peer-repo-terms">
              {repo.level === "contribute"
                ? t("artifactRepos.peerRepo.termsContribute", {
                    host,
                    day: dayLabel(repo.expires_at),
                  })
                : t("artifactRepos.peerRepo.termsRead", { host, day: dayLabel(repo.expires_at) })}
            </p>
            {!repo.connected && (
              <div className={styles.info} data-testid="peer-repo-offline">
                <WifiOff size={16} aria-hidden="true" />
                <p>
                  {rich(
                    t(
                      "artifactRepos.peerRepo.offline",
                      protect({ host, ago: ago(repo.seen_at), seen: seenLabel(repo.seen_at) }),
                    ),
                    [(s) => <b>{s}</b>],
                  )}
                </p>
              </div>
            )}
            {repo.items.length === 0 ? (
              <Panel
                faceClassName={styles.face}
                tone="quiet"
                rail="none"
                className={styles.empty}
                data-testid="peer-repo-empty"
              >
                <Callsign title={repo.name} value={t("artifactRepos.common.noItems")} />
                <p className={styles.note}>{t("artifactRepos.peerRepo.empty")}</p>
              </Panel>
            ) : (
              <div
                className={styles.list}
                role="list"
                aria-label={t("artifactRepos.common.itemsIn", { repo: repo.name })}
              >
                <div className={`${styles.lhead} ${styles.peerItemGrid}`} aria-hidden="true">
                  <span>{t("artifactRepos.common.col.kind")}</span>
                  <span>{t("artifactRepos.common.col.item")}</span>
                  <span>{t("artifactRepos.common.col.addedBy")}</span>
                  <span>{t("artifactRepos.common.col.size")}</span>
                  <span>{t("artifactRepos.peerRepo.col.here")}</span>
                  <span />
                </div>
                {repo.items.map((i) => {
                  const here = hereState(i);
                  const by = remoteAddedBy(i.added_by, repo.peer_name, brand.name);
                  const busy = opening === i.item_id;
                  return (
                    <div
                      key={i.item_id}
                      className={`${styles.row} ${styles.peerItemGrid}`}
                      role="listitem"
                      data-item={i.item_id}
                      data-here={here.kind}
                    >
                      <div className={styles.kindCol}>
                        <KindTag kind={i.kind} />
                      </div>
                      <div className={styles.main}>
                        <div className={styles.mtop}>
                          <KindTag kind={i.kind} />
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
                        {here.kind === "failed" && (
                          <p className={styles.copyFailed} data-testid="copy-failed-message">
                            {here.message}
                          </p>
                        )}
                      </div>
                      <div className={styles.prov}>
                        <span className={styles.provTop}>
                          <b className={styles.byWho}>{by}</b>
                        </span>
                      </div>
                      <div className={styles.num}>
                        {formatSize(i.bytes)}
                        <small>{revLabel(i.revision)}</small>
                      </div>
                      <div className={`${styles.visCol} ${styles.hereCol}`} data-testid="here">
                        <HereCell here={here} />
                      </div>
                      <div className={styles.visM}>
                        <HereCell here={here} />
                      </div>
                      <div className={styles.acts}>
                        {here.kind === "copied" ? (
                          <a
                            className={styles.rowBtn}
                            href={appUrl(hostedArtifactPath(here.artifactId))}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={t("artifactRepos.common.openInNewTab", { title: i.title })}
                          >
                            <ExternalLink size={14} aria-hidden="true" />
                            {t("artifactRepos.common.open")}
                          </a>
                        ) : here.kind === "failed" ? (
                          <button
                            type="button"
                            className={styles.rowBtn}
                            disabled={busy}
                            aria-label={t("artifactRepos.peerRepo.retryAria", { title: i.title })}
                            onClick={() => void open(i)}
                          >
                            <RotateCw size={14} aria-hidden="true" />
                            {t("artifactRepos.common.tryAgain")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={styles.rowBtn}
                            disabled={busy || here.kind === "copying"}
                            aria-label={t("artifactRepos.peerRepo.copyAria", { title: i.title })}
                            onClick={() => void open(i)}
                          >
                            <Download size={14} aria-hidden="true" />
                            {here.kind === "copying"
                              ? t("artifactRepos.peerRepo.copying")
                              : busy
                                ? t("artifactRepos.peerRepo.opening")
                                : t("artifactRepos.common.open")}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {offers && offers.length > 0 && (
              <section
                className={styles.accessSection}
                aria-labelledby="peer-repo-offers-head"
                data-testid="peer-repo-offers"
              >
                <h2 className={styles.sh2} id="peer-repo-offers-head">
                  {t("artifactRepos.peerRepo.offersHead")}
                </h2>
                <div
                  className={styles.list}
                  role="list"
                  aria-label={t("artifactRepos.peerRepo.offersAria", { repo: repo.name })}
                >
                  {offers.map((o) => (
                    <OfferRow key={o.client_key} offer={o} items={repo.items} />
                  ))}
                </div>
                {offersOpen && (
                  <p className={styles.note}>
                    {t("artifactRepos.peerRepo.offersNote", { host, product: brand.name })}
                  </p>
                )}
              </section>
            )}
            <div className={styles.warn} data-testid="peer-repo-untrusted">
              <TriangleAlert size={16} aria-hidden="true" />
              <p>{t("artifactRepos.peerRepo.untrusted")}</p>
            </div>
          </>
        )}
        <p className={styles.status} role="status">
          {said(t, status)}
        </p>
      </div>
      {offering && repo && (
        <OfferArtifactDialog
          repo={repo}
          returnFocusTo={offering.returnTo}
          onClose={() => setOffering(null)}
          onOffered={(offer) => {
            setOffering(null);
            // The host's name is kept as a message too when it has none here, so the line reads
            // in the language it is shown in.
            const to = repo.peer_name || keep("artifactRepos.common.aPairedInstance");
            setStatus(
              offer.state === "refused"
                ? keep("artifactRepos.peerRepo.refused", { host: to, title: offer.title })
                : keep("artifactRepos.peerRepo.onItsWay", { host: to, title: offer.title }),
            );
            setOffers((cur) => [offer, ...(cur ?? []).filter((o) => o.client_key !== offer.client_key)]);
            void loadOffers();
          }}
        />
      )}
    </div>
  );
}

/** One offer under "Your offers" (frame 6): the artifact, "your offer", its size, and the host's
 *  state as a tag (REFUSED and UNKNOWN as warnings), with what it became or why not. */
function OfferRow({ offer, items }: { offer: RepoOffer; items: RemoteRepoItem[] }) {
  const t = useT();
  const brand = useBrand();
  const label = offerStateLabel(offer.state);
  const warn = offer.state === "refused" || offer.state === "unknown";
  const outcome = offerOutcome(offer, items, brand.name);
  const tag = (
    <span className={warn ? `${styles.fact} ${styles.factWarn}` : styles.fact}>{label}</span>
  );
  return (
    <div
      className={`${styles.row} ${styles.peerItemGrid}`}
      role="listitem"
      data-offer={offer.client_key}
      data-state={offer.state}
    >
      <div className={styles.kindCol}>
        <KindTag kind={offer.kind} />
      </div>
      <div className={styles.main}>
        <div className={styles.mtop}>
          <KindTag kind={offer.kind} />
          <span className={styles.meta}>
            <b>{revLabel(offer.artifact_rev)}</b>
            <span className={styles.dot}>{formatSize(offer.bytes)}</span>
            <span className={styles.dot}>{ago(offer.created_at)}</span>
          </span>
        </div>
        <span className={styles.title} title={offer.title}>
          {offer.title}
        </span>
        {outcome &&
          (warn ? (
            <p className={styles.copyFailed} data-testid="offer-outcome">
              {outcome}
            </p>
          ) : (
            <p className={styles.why} data-testid="offer-outcome">
              {outcome}
            </p>
          ))}
      </div>
      <div className={styles.prov}>
        <span className={styles.provTop}>
          <b className={styles.byWho}>{t("artifactRepos.peerRepo.yourOffer")}</b>
        </span>
      </div>
      <div className={styles.num}>
        {formatSize(offer.bytes)}
        <small>
          {t("artifactRepos.peerRepo.files", { count: offer.files, n: String(offer.files) })}
        </small>
      </div>
      <div className={`${styles.visCol} ${styles.hereCol}`} data-testid="offer-state">
        {tag}
      </div>
      <div className={styles.visM}>
        {tag}
      </div>
      <div className={styles.acts} />
    </div>
  );
}
