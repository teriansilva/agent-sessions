import { Suspense, useCallback, useEffect, useId, useState } from "react";
import { ApiError, api } from "../../lib/api";
import { shortDate } from "../../lib/federation";
import {
  alongText,
  applyModeWord,
  kindLabel,
  proposalWord,
  sharedState,
  type LibraryGrant,
  type Proposal,
  type SharedItem,
} from "../../lib/librarySharing";
import { Disclosure } from "../hud/Controls";
import { Led } from "../hud/Meters";
import { PlaybookDialog } from "../playbooks/PlaybookDialog";
import btn from "../ui/actionButton.module.css";
import styles from "../federation/Peers.module.css";
import { useAnswerFence } from "../federation/useAnswerFence";
import own from "./librarySharing.module.css";
import { ProposalReview, ProposeChange, UpdateReview } from "./lazySheets";

/** The decided proposals a row keeps showing, newest first, beside every waiting one. */
const DECIDED_SHOWN = 3;

const PROPOSAL_WORD: Record<string, string> = {
  pending: "Waiting for you",
  applying: "Being applied",
  applied: "Accepted",
  stale: "Stale",
  rejected: "Turned down",
  withdrawn: "Withdrawn",
  refused: "Refused",
};

type Confirm =
  | { what: "revoke"; grant: LibraryGrant; from: HTMLElement }
  | { what: "edits"; grant: LibraryGrant; from: HTMLElement }
  | { what: "stop"; item: SharedItem; from: HTMLElement }
  | { what: "auto"; item: SharedItem; from: HTMLElement };

function message(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** Library items shared with one peer, in both directions (#2128, board 5), under its row in
 *  Settings → Peers beside the session shares (#2055).
 *
 *  - **Library items shared with <peer>** (this instance owns them): kind, title, what goes
 *    along, the expiry (Never by default), the level and **Revoke** (confirmed: their copy stays).
 *  - **Library items <peer> shares** (this instance keeps mirrors): the state words of the
 *    Library's *Shared with me*, whether updates are reviewed or automatic, **Review update** when
 *    one waits, the share's update mode (**Apply automatically…**, confirmed, or **Review each
 *    update**), and **Stop syncing** (confirmed: the copy stays as an ordinary item). A detached
 *    copy has no action: it is an ordinary local item.
 *  - A process that does not serve federation (`owner` false) lists both and offers everything
 *    but **Review update**: the server answers an accept there with `not_owner`. */
export function PeerLibraryShares({
  peerId,
  peerName,
  owner,
  shared,
  onChanged,
}: {
  peerId: string;
  peerName: string;
  owner: boolean;
  /** Everything peers share with this instance; this shows this peer's part. */
  shared: readonly SharedItem[];
  /** Re-read the shared list after a decision here. */
  onChanged: () => void;
}) {
  const [grants, setGrants] = useState<LibraryGrant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [reviewing, setReviewing] = useState<{ item: SharedItem; from: HTMLElement } | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [judging, setJudging] = useState<{ proposal: Proposal; from: HTMLElement } | null>(null);
  const [proposing, setProposing] = useState<{ item: SharedItem; from: HTMLElement } | null>(null);
  // Open while an update waits, also when the shared list arrives after this row mounted, until
  // the operator opens or closes it themselves.
  const [opened, setOpened] = useState<boolean | null>(null);
  const outId = useId();
  const inId = useId();
  const ticket = useAnswerFence(peerId);

  const load = useCallback(() => {
    const current = ticket();
    return Promise.all([
      api.libraryGrants(peerId).then(
        (r) => {
          if (current()) setGrants(Array.isArray(r?.grants) ? r.grants : []);
        },
        () => {
          if (current()) setGrants((prev) => prev ?? []);
        },
      ),
      // Changes this peer proposed to items shared with it at Edit (#2128 P3).
      api.libraryProposals().then(
        (r) => {
          if (current())
            setProposals((Array.isArray(r?.proposals) ? r.proposals : []).filter((p) => p.peer_id === peerId));
        },
        () => undefined,
      ),
    ]);
  }, [peerId, ticket]);
  useEffect(() => {
    void load();
  }, [load]);

  const decide = async () => {
    if (!confirm || busy) return;
    const current = ticket();
    setBusy(true);
    setError(null);
    try {
      if (confirm.what === "revoke") await api.revokeLibraryGrant(confirm.grant.grant_id);
      else if (confirm.what === "edits") await api.setLibraryGrantApplyMode(confirm.grant.grant_id, "auto");
      else if (confirm.what === "auto")
        await api.setLibraryApplyMode(confirm.item.peer_id, confirm.item.grant_id, "auto");
      else await api.stopLibrarySync(confirm.item.peer_id, confirm.item.grant_id);
      if (current()) setConfirm(null);
    } catch (e) {
      if (current())
        setError(
          message(
            e,
            confirm.what === "revoke"
              ? "Couldn’t revoke that share."
              : confirm.what === "auto" || confirm.what === "edits"
                ? "Couldn’t change how its updates land."
                : "Couldn’t stop syncing it.",
          ),
        );
      if (current()) setConfirm(null);
    } finally {
      await load();
      onChanged();
      if (current()) setBusy(false);
    }
  };

  /** Back to reviewing each change a peer proposes: a narrowing, so no confirm. */
  const reviewEachChange = async (grant: LibraryGrant) => {
    if (busy) return;
    const current = ticket();
    setBusy(true);
    setError(null);
    try {
      await api.setLibraryGrantApplyMode(grant.grant_id, "review");
    } catch (e) {
      if (current()) setError(message(e, "Couldn’t change how their changes land."));
    } finally {
      await load();
      if (current()) setBusy(false);
    }
  };

  /** Back to reviewing each update: a narrowing, so no confirm. */
  const reviewEach = async (item: SharedItem) => {
    if (busy) return;
    const current = ticket();
    setBusy(true);
    setError(null);
    try {
      await api.setLibraryApplyMode(item.peer_id, item.grant_id, "review");
    } catch (e) {
      if (current()) setError(message(e, "Couldn’t change how its updates land."));
    } finally {
      onChanged();
      if (current()) setBusy(false);
    }
  };

  const out = grants ?? [];
  const received = shared.filter((s) => s.peer_id === peerId);
  const waiting = received.some((s) => s.state === "shared" && s.update);
  const proposed = proposals.filter((p) => p.state === "pending" || p.state === "applying");
  const decided = proposals.filter((p) => p.state !== "pending" && p.state !== "applying").slice(0, DECIDED_SHOWN);

  return (
    <Disclosure
      className={styles.shares}
      testId="peer-library-shares"
      open={opened ?? (waiting || proposed.length > 0)}
      onOpenChange={setOpened}
      summary={
        <span data-testid="peer-library-counts">
          Library · <b>{out.length} shared · {received.length} received</b>
          {waiting && <span className={own.waitWord}> · update waiting</span>}
          {proposed.length > 0 && (
            <span className={own.waitWord} data-testid="peer-library-proposed-count">
              {" "}
              · {proposed.length} {proposed.length === 1 ? "change" : "changes"} proposed
            </span>
          )}
        </span>
      }
    >
      <div className={styles.sharesBody}>
        <section aria-labelledby={outId} data-testid="peer-library-out">
          <h4 id={outId} className={styles.sharesHead}>
            Library items shared with {peerName} · {out.length}
          </h4>
          {out.length === 0 ? (
            <p className={styles.rowMeta}>
              You share no Library items with {peerName}. Use <b>Share with a peer…</b> on a skill or
              playbook.
            </p>
          ) : (
            <>
              <ul className={styles.grants}>
                {out.map((g) => {
                  const along = alongText(g.along);
                  const until = g.expires_at == null ? "Never" : `until ${shortDate(g.expires_at)}`;
                  return (
                    <li key={g.grant_id} className={`${styles.grant} ${own.libRow}`} data-testid="peer-library-grant">
                      <span className={own.kindChip}>{kindLabel(g.kind)}</span>
                      <span className={own.rowMain}>
                        <span className={styles.grantTitle}>{g.title || g.id}</span>
                        <span className={styles.rowMeta}>{along ? `${along} · ${until}` : until}</span>
                      </span>
                      <span className={own.useTag}>{g.level}</span>
                      <span className={own.rowActions}>
                        {g.level === "edit" &&
                          (g.apply_mode === "auto" ? (
                            <button
                              type="button"
                              className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                              aria-label={`Review each change ${peerName} proposes to ${g.title || g.id}`}
                              data-testid="peer-library-edits-mode"
                              disabled={busy}
                              onClick={() => void reviewEachChange(g)}
                            >
                              Review each change
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                              aria-label={`Apply changes ${peerName} proposes to ${g.title || g.id} automatically`}
                              data-testid="peer-library-edits-mode"
                              disabled={busy}
                              onClick={(e) => setConfirm({ what: "edits", grant: g, from: e.currentTarget })}
                            >
                              Apply their changes automatically…
                            </button>
                          ))}
                        <button
                          type="button"
                          className={`${btn.danger} ${btn.compact} ${own.rowAction}`}
                          aria-label={`Revoke ${g.title || g.id} for ${peerName}`}
                          disabled={busy}
                          onClick={(e) => setConfirm({ what: "revoke", grant: g, from: e.currentTarget })}
                        >
                          Revoke
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
              <p className={styles.rowMeta}>
                Revoking keeps their copy: it becomes theirs, marked no longer shared. Known secret
                values never travel.
              </p>
            </>
          )}
          {(proposed.length > 0 || decided.length > 0) && (
            <div data-testid="peer-library-proposals">
              <h4 className={styles.sharesHead}>
                Changes {peerName} proposed · {proposed.length} waiting
              </h4>
              <ul className={styles.grants}>
                {[...proposed, ...decided].map((p) => {
                  const open = p.state === "pending";
                  return (
                    <li
                      key={p.operation_id}
                      className={`${styles.grant} ${own.libRow}`}
                      data-testid="peer-library-proposal"
                      data-state={p.stale && open ? "stale" : p.state}
                    >
                      <span className={own.kindChip}>{kindLabel(p.kind)}</span>
                      <span className={own.rowMain}>
                        <span className={styles.grantTitle}>{p.title || p.id}</span>
                        <span className={styles.rowMeta}>proposed {shortDate(p.received_at)}</span>
                      </span>
                      <span className={own.stateWord}>
                        <Led tone={open && !p.stale ? "att" : "idle"} />
                        {p.stale && open ? "Changed since" : (PROPOSAL_WORD[p.state] ?? p.state)}
                      </span>
                      <span className={own.rowActions}>
                        <button
                          type="button"
                          className={`${open && !p.stale ? btn.primary : btn.ghost} ${btn.compact} ${own.rowAction}`}
                          data-testid="peer-library-proposal-review"
                          onClick={(e) => setJudging({ proposal: p, from: e.currentTarget })}
                        >
                          {open ? "Review change" : "View"}
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
        <section aria-labelledby={inId} data-testid="peer-library-in">
          <h4 id={inId} className={styles.sharesHead}>
            Library items {peerName} shares · {received.length}
          </h4>
          {received.length === 0 ? (
            <p className={styles.rowMeta}>{peerName} shares no Library items with this instance.</p>
          ) : (
            <ul className={styles.grants}>
              {received.map((s) => {
                const st = sharedState(s);
                const synced = s.state === "shared";
                return (
                  <li
                    key={s.grant_id}
                    className={`${styles.grant} ${own.libRow}`}
                    data-testid="peer-library-received"
                    data-state={st.kind}
                  >
                    <span className={own.kindChip}>{kindLabel(s.kind)}</span>
                    <span className={own.rowMain}>
                      <span className={styles.grantTitle}>{s.title || s.owner_item_id}</span>
                      <span className={styles.rowMeta}>
                        shared by {s.peer_name} ·{" "}
                        {synced ? applyModeWord(s.apply_mode) : "a local copy you can edit"}
                      </span>
                      {synced && proposalWord(s.proposal, s.peer_name) && (
                        <span className={styles.rowMeta} data-testid="peer-library-proposal-state">
                          {proposalWord(s.proposal, s.peer_name)}
                        </span>
                      )}
                    </span>
                    {synced ? (
                      <span className={own.stateWord} data-testid="peer-library-state">
                        <Led tone={st.led ?? "idle"} />
                        {st.word}
                      </span>
                    ) : (
                      <span className={own.detachedStamp}>No longer shared</span>
                    )}
                    {synced && (
                      <span className={own.rowActions}>
                        {s.update && owner && (
                          <button
                            type="button"
                            className={`${btn.primary} ${btn.compact} ${own.rowAction}`}
                            data-testid="peer-library-review"
                            onClick={(e) => setReviewing({ item: s, from: e.currentTarget })}
                          >
                            Review update
                          </button>
                        )}
                        {s.level === "edit" && s.local_id && !s.update && (
                          <button
                            type="button"
                            className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                            aria-label={`Propose a change to ${s.title || s.owner_item_id}`}
                            data-testid="peer-library-propose"
                            disabled={busy || s.proposal?.state === "sending" || s.proposal?.state === "pending"}
                            onClick={(e) => setProposing({ item: s, from: e.currentTarget })}
                          >
                            Propose a change…
                          </button>
                        )}
                        {s.apply_mode === "auto" ? (
                          <button
                            type="button"
                            className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                            aria-label={`Review each update of ${s.title || s.owner_item_id}`}
                            data-testid="peer-library-mode"
                            disabled={busy}
                            onClick={() => void reviewEach(s)}
                          >
                            Review each update
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                            aria-label={`Apply updates of ${s.title || s.owner_item_id} automatically`}
                            data-testid="peer-library-mode"
                            disabled={busy}
                            onClick={(e) => setConfirm({ what: "auto", item: s, from: e.currentTarget })}
                          >
                            Apply automatically…
                          </button>
                        )}
                        <button
                          type="button"
                          className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                          aria-label={`Stop syncing ${s.title || s.owner_item_id}`}
                          disabled={busy}
                          onClick={(e) => setConfirm({ what: "stop", item: s, from: e.currentTarget })}
                        >
                          Stop syncing
                        </button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {!owner && (
            <p className={styles.rowMeta} data-testid="peer-library-not-owner">
              Another BattleLab process serves federation: the lists show, and a waiting update is
              reviewed in that process.
            </p>
          )}
        </section>
        {error && (
          <p className="nj-error" role="alert">
            {error}
          </p>
        )}
      </div>
      {confirm && (
        <PlaybookDialog
          tag={
            confirm.what === "revoke"
              ? "Revoke share"
              : confirm.what === "edits"
                ? "Automatic changes"
                : confirm.what === "auto"
                  ? "Automatic updates"
                  : "Stop syncing"
          }
          title={
            confirm.what === "revoke"
              ? `Revoke “${confirm.grant.title || confirm.grant.id}” for ${peerName}?`
              : confirm.what === "edits"
                ? `Apply the changes ${peerName} proposes to “${confirm.grant.title || confirm.grant.id}” automatically?`
                : confirm.what === "auto"
                ? `Apply ${peerName}’s updates to “${confirm.item.title || confirm.item.owner_item_id}” automatically?`
                : `Stop syncing “${confirm.item.title || confirm.item.owner_item_id}”?`
          }
          danger={confirm.what === "revoke" || confirm.what === "stop"}
          busy={busy}
          returnFocusTo={confirm.from}
          confirmLabel={
            confirm.what === "revoke"
              ? "Revoke"
              : confirm.what === "auto" || confirm.what === "edits"
                ? "Apply automatically"
                : "Stop syncing"
          }
          onCancel={() => setConfirm(null)}
          onConfirm={() => void decide()}
        >
          <p>
            {confirm.what === "edits"
              ? `Each change ${peerName} proposes is saved into your ${kindLabel(confirm.grant.kind).toLowerCase()} without your review, if it was made against your current revision and holds none of your stored secrets. Your agents, and everyone else it is shared with, get it from then on. Turn it back to Review each change here at any time.`
              : confirm.what === "revoke"
              ? `${peerName} stops getting updates. Its copy${confirm.grant.along ? ` of the ${kindLabel(confirm.grant.kind).toLowerCase()} and its ${alongText(confirm.grant.along).slice(2)}` : ""} stays there, marked no longer shared. Nothing is deleted on either side.`
              : confirm.what === "auto"
                ? `Each update ${peerName} saves lands without a review, and your agents read it from then on. An update that changes something a specialist pins still waits for you. Turn it back to Review each update here at any time.`
                : `Your copy stays and becomes an ordinary ${kindLabel(confirm.item.kind).toLowerCase()} you can edit. ${peerName}’s updates stop reaching it.`}
          </p>
        </PlaybookDialog>
      )}
      <Suspense fallback={null}>
        {judging && (
          <ProposalReview
            proposal={judging.proposal}
            returnFocusTo={judging.from}
            onClose={() => setJudging(null)}
            onSettled={() => void load()}
          />
        )}
      </Suspense>
      <Suspense fallback={null}>
        {proposing && (
          <ProposeChange
            item={proposing.item}
            returnFocusTo={proposing.from}
            onClose={() => setProposing(null)}
            onSent={onChanged}
          />
        )}
      </Suspense>
      <Suspense fallback={null}>
        {reviewing && (
          <UpdateReview
            item={reviewing.item}
            owner={owner}
            returnFocusTo={reviewing.from}
            onClose={() => setReviewing(null)}
            onSettled={onChanged}
          />
        )}
      </Suspense>
    </Disclosure>
  );
}
