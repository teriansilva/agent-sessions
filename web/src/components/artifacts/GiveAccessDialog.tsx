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

import { ApiError, api } from "../../lib/api";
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

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : "The request failed. Try again.";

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
  onCopied?: (message: string) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const peerId = useId();
  const levelId = useId();
  const untilId = useId();
  const [peers, setPeers] = useState<FederationPeer[] | null>(null);
  const [peersError, setPeersError] = useState("");
  const [peer, setPeer] = useState("");
  const levels = access.levels.length ? access.levels : [access.default_level || "read"];
  const [level, setLevel] = useState(
    levels.includes(access.default_level) ? access.default_level : levels[0],
  );
  const choices = useMemo(
    () => expiryChoices(access.max_expires_in_by_level[level]),
    [access.max_expires_in_by_level, level],
  );
  const [until, setUntil] = useState<string | null>(null);
  const chosen =
    choices.find((c) => c.id === until) ??
    defaultExpiry(choices, access.default_expires_in[level]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The grant just given, while the dialog offers its link (#2709).
  const [given, setGiven] = useState<RepoGrant | null>(null);
  const [copied, setCopied] = useState("");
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
    const who = given.peer_name || "That instance";
    return (
      <ArtifactDialog
        tag="Repository"
        value={repo.name}
        title={`${who} can ${given.level === "contribute" ? "read and add to" : "read"} “${repo.name}”`}
        onClose={() => onGiven(given)}
        returnFocusTo={returnFocusTo}
        testId="repo-access-dialog"
        actions={
          <button type="button" className={styles.ghost} onClick={() => onGiven(given)}>
            Done
          </button>
        }
      >
        <div className={styles.repoForm} data-testid="repo-access-given">
          <p className={styles.note}>
            Until {dayLabel(given.expires_at)}. Send them the link: it opens this repository on
            their instance after they sign in, and gives nothing by itself.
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
            {copied}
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
      tag="Repository"
      value={repo.name}
      title={`Give a paired instance access to “${repo.name}”`}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="repo-access-dialog"
      actions={
        <>
          <button type="button" className={styles.ghost} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={!peer || busy}
            onClick={() => void give()}
          >
            {busy ? "Giving access…" : "Give access"}
          </button>
        </>
      }
    >
      <div className={styles.repoForm}>
        <label className={styles.fieldLbl} htmlFor={peerId}>
          Instance
        </label>
        {peers === null && !peersError ? (
          <p className={styles.note}>Reading your paired instances…</p>
        ) : peers && peers.length === 0 ? (
          <p className={styles.note} data-testid="repo-access-no-peers">
            No paired instance yet. Pair one in Settings → Peers, then give it access here.
          </p>
        ) : peers ? (
          <select
            id={peerId}
            className={`nj-field ${styles.select} ${styles.optInput}`}
            value={peer}
            onChange={(e) => setPeer(e.target.value)}
          >
            {!peer && <option value="">Choose an instance</option>}
            {peers.map((p) => (
              <option key={p.peer_id} value={p.peer_id} disabled={granted.has(p.peer_id)}>
                {p.name}
                {granted.has(p.peer_id) ? " (has access)" : ""}
              </option>
            ))}
          </select>
        ) : null}
        {peersError && (
          <p className={styles.error} role="alert">
            {peersError}
          </p>
        )}
        <p className={styles.note}>Only instances you paired in Settings → Peers.</p>

        <span className={styles.optLbl} id={levelId}>
          Access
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
        <p className={styles.note}>{levelHint(level)}</p>

        <span className={styles.optLbl} id={untilId}>
          Until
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
          {longest ? `${longest} ` : ""}Ends {dayLabel(ends)}. You can end it sooner from the
          repository page.
        </p>

        <div className={styles.warn} data-testid="repo-access-warning">
          <TriangleAlert size={16} aria-hidden="true" />
          {level === "contribute" ? (
            <p>
              <b>
                Their additions use this repository's storage:{" "}
                {storageLeftLabel(repo.bytes, repo.quota_bytes)}.
              </b>{" "}
              They can copy every item, and a copy stays on their machine after their access ends.
            </p>
          ) : (
            <p>
              <b>They can copy every item in this repository, including the ones added later.</b>{" "}
              A copy stays on their machine after their access ends.
            </p>
          )}
        </div>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </ArtifactDialog>
  );
}
