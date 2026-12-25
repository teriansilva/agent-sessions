/** Give access (#2347 P2 + P3, mockup frames 2 and 5): give one paired instance access to a
 *  repository hosted here. The instance is one of the peers paired in Settings → Peers (trusted
 *  only); the level control is drawn from the server's `levels`. Switching level resets "Until" to
 *  that level's choices, bounded by its longest: Read 30 days, 90 days (the default), 1 year;
 *  Contribute 7 days, 30 days (the default), 90 days. The warning says what the level means before
 *  anything is sent: copies outlive access, and Contribute's additions use this repository's
 *  remaining storage. A refusal shows the server's own words and keeps the dialog open.
 *
 *  Once given (#2709), when this BattleLab can name itself in a link (`host_peer_id`), the dialog
 *  stays open on "<instance> can read <repository>" with Copy link for that instance and Done:
 *  the link is the one thing the other operator needs next. Done, Esc and the close all report
 *  the grant (`onGiven`). */
import { useEffect, useId, useMemo, useState } from "react";
import { TriangleAlert } from "lucide-react";

import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { nowSeconds } from "../../lib/shareFormat";
import type { FederationPeer } from "../../lib/federation";
import type { ArtifactRepo } from "../../types/artifacts";
import type { RepoAccessList, RepoGrant } from "../../types/remoteRepos";
import { ArtifactDialog } from "./ArtifactDialog";
import { CopyPeerLink } from "./CopyPeerLink";
import { peerLinks } from "./peerLinkModel";
import {
  dayLabel,
  defaultExpiry,
  expiryChoices,
  levelHint,
  levelLabel,
  longestNote,
  storageLeftLabel,
} from "./remoteRepoModel";
import styles from "./artifacts.module.css";

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : keep("artifactRepos.common.requestFailed");

export function GiveAccessDialog({
  repo,
  access,
  onClose,
  onGiven,
  onCopied,
  returnFocusTo,
}: {
  repo: ArtifactRepo;
  access: RepoAccessList;
  onClose: () => void;
  onGiven: (grant: RepoGrant) => void;
  /** Words for the page's status line once a link is copied (#2709). */
  onCopied?: (message: Said) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const brand = useBrand();
  const peerId = useId();
  const levelId = useId();
  const untilId = useId();
  const [peers, setPeers] = useState<FederationPeer[] | null>(null);
  const [peersError, setPeersError] = useState<Said>("");
  const [peer, setPeer] = useState("");
  const levels = access.levels.length ? access.levels : [access.default_level || "read"];
  const [level, setLevel] = useState(
    levels.includes(access.default_level) ? access.default_level : levels[0],
  );
  // Not memoised: a choice's label is text in the current language.
  const choices = expiryChoices(access.max_expires_in_by_level[level]);
  const [until, setUntil] = useState<string | null>(null);
  const chosen =
    choices.find((c) => c.id === until) ??
    defaultExpiry(choices, access.default_expires_in[level]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  // The grant just given, while the dialog offers its link (#2709).
  const [given, setGiven] = useState<RepoGrant | null>(null);
  const [copied, setCopied] = useState<Said>("");
  // "Ends …" counts from when the dialog opened; a day's resolution needs nothing fresher.
  const [openedAt] = useState(nowSeconds);

  useEffect(() => {
    let live = true;
    api.federation().then(
      (state) => {
        if (!live) return;
        const trusted = state.peers.filter((p) => p.state === "trusted");
        setPeers(trusted);
        const has = new Set(access.grants.filter((g) => g.repo_id === repo.id).map((g) => g.peer_id));
        const first = trusted.find((p) => !has.has(p.peer_id));
        if (first) setPeer((cur) => cur || first.peer_id);
      },
      (e: unknown) => live && setPeersError(message(e)),
    );
    return () => {
      live = false;
    };
  }, [access.grants, repo.id]);

  const granted = useMemo(
    () => new Set(access.grants.filter((g) => g.repo_id === repo.id).map((g) => g.peer_id)),
    [access.grants, repo.id],
  );

  const give = async () => {
    if (!peer || busy) return;
    setBusy(true);
    setError("");
    try {
      const { grant } = await api.giveRepoAccess(repo.id, {
        peer_id: peer,
        level,
        expires_in: chosen.seconds,
      });
      if (access.host_peer_id) {
        setGiven(grant);
        setBusy(false);
      } else onGiven(grant);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  if (given) {
    const links = peerLinks({ ...access, grants: [given] }, repo.id);
    const who = given.peer_name || t("artifactRepos.model.thatInstance");
    return (
      <ArtifactDialog
        tag={t("artifactRepos.give.tag")}
        value={repo.name}
        title={
          given.level === "contribute"
            ? t("artifactRepos.give.givenContribute", { who, repo: repo.name })
            : t("artifactRepos.give.givenRead", { who, repo: repo.name })
        }
        onClose={() => onGiven(given)}
        returnFocusTo={returnFocusTo}
        testId="repo-access-dialog"
        actions={
          <button type="button" className={styles.ghost} onClick={() => onGiven(given)}>
            {t("artifactRepos.give.done")}
          </button>
        }
      >
        <div className={styles.repoForm} data-testid="repo-access-given">
          <p className={styles.note}>
            {t("artifactRepos.give.givenNote", { day: dayLabel(given.expires_at) })}
          </p>
          <div className={styles.btnRow}>
            <CopyPeerLink
              links={links}
              what="repository"
              subject={repo.name}
              className={styles.primary}
              testId="repo-access-copy-link"
              onCopied={(words) => {
                setCopied(words);
                onCopied?.(words);
              }}
            />
          </div>
          <p className={styles.note} role="status" data-testid="repo-access-copied">
            {said(t, copied)}
          </p>
          {links[0] && <p className={styles.linkUrl}>{links[0].text}</p>}
        </div>
      </ArtifactDialog>
    );
  }

  const ends = openedAt + chosen.seconds;
  const longest = longestNote(level, access.max_expires_in_by_level[level]);
  return (
    <ArtifactDialog
      tag={t("artifactRepos.give.tag")}
      value={repo.name}
      title={t("artifactRepos.give.title", { repo: repo.name })}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="repo-access-dialog"
      actions={
        <>
          <button type="button" className={styles.ghost} onClick={onClose}>
            {t("app.dialog.common.cancel")}
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={!peer || busy}
            onClick={() => void give()}
          >
            {busy ? t("artifactRepos.give.giving") : t("artifactRepos.give.give")}
          </button>
        </>
      }
    >
      <div className={styles.repoForm}>
        <label className={styles.fieldLbl} htmlFor={peerId}>
          {t("artifactRepos.give.instance")}
        </label>
        {peers === null && !peersError ? (
          <p className={styles.note}>{t("artifactRepos.give.readingPeers")}</p>
        ) : peers && peers.length === 0 ? (
          <p className={styles.note} data-testid="repo-access-no-peers">
            {t("artifactRepos.give.noPeers")}
          </p>
        ) : peers ? (
          <select
            id={peerId}
            className={`nj-field ${styles.select} ${styles.optInput}`}
            value={peer}
            onChange={(e) => setPeer(e.target.value)}
          >
            {!peer && <option value="">{t("artifactRepos.give.choose")}</option>}
            {peers.map((p) => (
              <option key={p.peer_id} value={p.peer_id} disabled={granted.has(p.peer_id)}>
                {granted.has(p.peer_id) ? t("artifactRepos.give.hasAccess", { name: p.name }) : p.name}
              </option>
            ))}
          </select>
        ) : null}
        {peersError && (
          <p className={styles.error} role="alert">
            {said(t, peersError)}
          </p>
        )}
        <p className={styles.note}>{t("artifactRepos.give.onlyPaired")}</p>

        <span className={styles.optLbl} id={levelId}>
          {t("artifactRepos.give.access")}
        </span>
        <div className={styles.presets} role="group" aria-labelledby={levelId}>
          {levels.map((l) => (
            <button
              key={l}
              type="button"
              className={styles.preset}
              aria-pressed={level === l}
              onClick={() => {
                setLevel(l);
                setUntil(null);
              }}
            >
              {levelLabel(l)}
            </button>
          ))}
        </div>
        <p className={styles.note}>{levelHint(level, brand.name)}</p>

        <span className={styles.optLbl} id={untilId}>
          {t("artifactRepos.give.until")}
        </span>
        <div className={styles.presets} role="group" aria-labelledby={untilId}>
          {choices.map((c) => (
            <button
              key={c.id}
              type="button"
              className={styles.preset}
              aria-pressed={chosen.id === c.id}
              onClick={() => setUntil(c.id)}
            >
              {c.label}
            </button>
          ))}
        </div>
        <p className={styles.note} data-testid="repo-access-ends">
          {longest
            ? t("artifactRepos.give.endsLongest", { longest, day: dayLabel(ends) })
            : t("artifactRepos.give.ends", { day: dayLabel(ends) })}
        </p>

        <div className={styles.warn} data-testid="repo-access-warning">
          <TriangleAlert size={16} aria-hidden="true" />
          {level === "contribute" ? (
            <p>
              {rich(
                t(
                  "artifactRepos.give.warnContribute",
                  protect({ left: storageLeftLabel(repo.bytes, repo.quota_bytes) }),
                ),
                [(s) => <b>{s}</b>],
              )}
            </p>
          ) : (
            <p>{rich(t("artifactRepos.give.warnRead"), [(s) => <b>{s}</b>])}</p>
          )}
        </div>
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
      </div>
    </ArtifactDialog>
  );
}
