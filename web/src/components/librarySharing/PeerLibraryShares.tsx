import { Suspense, useCallback, useEffect, useId, useState } from "react";
import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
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

/** A proposal's state in words; an unknown state shows as it came. */
function proposalStateWord(t: (id: string) => string, state: string): string {
  switch (state) {
    case "pending":
      return t("librarySharing.peer.state.pending");
    case "applying":
      return t("librarySharing.peer.state.applying");
    case "applied":
      return t("librarySharing.peer.state.applied");
    case "stale":
      return t("librarySharing.peer.state.stale");
    case "rejected":
      return t("librarySharing.peer.state.rejected");
    case "withdrawn":
      return t("librarySharing.peer.state.withdrawn");
    case "refused":
      return t("librarySharing.peer.state.refused");
    default:
      return state;
  }
}

type Confirm =
  | { what: "revoke"; grant: LibraryGrant; from: HTMLElement }
  | { what: "edits"; grant: LibraryGrant; from: HTMLElement }
  | { what: "stop"; item: SharedItem; from: HTMLElement }
  | { what: "auto"; item: SharedItem; from: HTMLElement };

function message(e: unknown, fallback: Said): Said {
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
  const t = useT();
  const brand = useBrand();
  const [grants, setGrants] = useState<LibraryGrant[] | null>(null);
  const [error, setError] = useState<Said | null>(null);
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
              ? keep("librarySharing.common.revokeFailed")
              : confirm.what === "auto" || confirm.what === "edits"
                ? keep("librarySharing.peer.modeFailed")
                : keep("librarySharing.common.stopFailed"),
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
      if (current()) setError(message(e, keep("librarySharing.peer.changesModeFailed")));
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
      if (current()) setError(message(e, keep("librarySharing.peer.modeFailed")));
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
          {rich(
            t(
              "librarySharing.peer.counts",
              protect({ shared: String(out.length), received: String(received.length) }),
            ),
            [(s) => <b>{s}</b>],
          )}
          {waiting && <span className={own.waitWord}> {t("librarySharing.peer.updateWaiting")}</span>}
          {proposed.length > 0 && (
            <span className={own.waitWord} data-testid="peer-library-proposed-count">
              {" "}
              {t("librarySharing.peer.proposedCount", { count: proposed.length, n: String(proposed.length) })}
            </span>
          )}
        </span>
      }
    >
      <div className={styles.sharesBody}>
        <section aria-labelledby={outId} data-testid="peer-library-out">
          <h4 id={outId} className={styles.sharesHead}>
            {t("librarySharing.peer.outHead", { peer: peerName, n: String(out.length) })}
          </h4>
          {out.length === 0 ? (
            <p className={styles.rowMeta}>
              {rich(t("librarySharing.peer.outNone", protect({ peer: peerName })), [(s) => <b>{s}</b>])}
            </p>
          ) : (
            <>
              <ul className={styles.grants}>
                {out.map((g) => {
                  const along = alongText(g.along);
                  const until =
                    g.expires_at == null
                      ? t("librarySharing.peer.never")
                      : t("librarySharing.share.until", { date: shortDate(g.expires_at) });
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
                              aria-label={t("librarySharing.peer.reviewEachChangeLabel", { peer: peerName, title: g.title || g.id })}
                              data-testid="peer-library-edits-mode"
                              disabled={busy}
                              onClick={() => void reviewEachChange(g)}
                            >
                              {t("librarySharing.peer.reviewEachChange")}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                              aria-label={t("librarySharing.peer.applyChangesLabel", { peer: peerName, title: g.title || g.id })}
                              data-testid="peer-library-edits-mode"
                              disabled={busy}
                              onClick={(e) => setConfirm({ what: "edits", grant: g, from: e.currentTarget })}
                            >
                              {t("librarySharing.peer.applyChanges")}
                            </button>
                          ))}
                        <button
                          type="button"
                          className={`${btn.danger} ${btn.compact} ${own.rowAction}`}
                          aria-label={t("librarySharing.peer.revokeLabel", { title: g.title || g.id, peer: peerName })}
                          disabled={busy}
                          onClick={(e) => setConfirm({ what: "revoke", grant: g, from: e.currentTarget })}
                        >
                          {t("librarySharing.common.revoke")}
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
              <p className={styles.rowMeta}>
                {t("librarySharing.peer.outHelp")}
              </p>
            </>
          )}
          {(proposed.length > 0 || decided.length > 0) && (
            <div data-testid="peer-library-proposals">
              <h4 className={styles.sharesHead}>
                {t("librarySharing.peer.proposalsHead", { peer: peerName, n: String(proposed.length) })}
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
                        <span className={styles.rowMeta}>
                          {t("librarySharing.peer.proposedOn", { date: shortDate(p.received_at) })}
                        </span>
                      </span>
                      <span className={own.stateWord}>
                        <Led tone={open && !p.stale ? "att" : "idle"} />
                        {p.stale && open ? t("librarySharing.peer.changedSince") : proposalStateWord(t, p.state)}
                      </span>
                      <span className={own.rowActions}>
                        <button
                          type="button"
                          className={`${open && !p.stale ? btn.primary : btn.ghost} ${btn.compact} ${own.rowAction}`}
                          data-testid="peer-library-proposal-review"
                          onClick={(e) => setJudging({ proposal: p, from: e.currentTarget })}
                        >
                          {open ? t("librarySharing.peer.reviewChange") : t("librarySharing.peer.view")}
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
            {t("librarySharing.peer.inHead", { peer: peerName, n: String(received.length) })}
          </h4>
          {received.length === 0 ? (
            <p className={styles.rowMeta}>{t("librarySharing.peer.inNone", { peer: peerName })}</p>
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
                        {t("librarySharing.peer.sharedByLine", {
                          peer: s.peer_name,
                          mode: synced ? applyModeWord(s.apply_mode) : t("librarySharing.peer.localCopy"),
                        })}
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
                      <span className={own.detachedStamp}>{t("librarySharing.peer.noLongerShared")}</span>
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
                            {t("librarySharing.common.reviewUpdate")}
                          </button>
                        )}
                        {s.level === "edit" && s.local_id && !s.update && (
                          <button
                            type="button"
                            className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                            aria-label={t("librarySharing.peer.proposeLabel", { title: s.title || s.owner_item_id })}
                            data-testid="peer-library-propose"
                            disabled={busy || s.proposal?.state === "sending" || s.proposal?.state === "pending"}
                            onClick={(e) => setProposing({ item: s, from: e.currentTarget })}
                          >
                            {t("librarySharing.common.propose")}
                          </button>
                        )}
                        {s.apply_mode === "auto" ? (
                          <button
                            type="button"
                            className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                            aria-label={t("librarySharing.peer.reviewEachUpdateLabel", { title: s.title || s.owner_item_id })}
                            data-testid="peer-library-mode"
                            disabled={busy}
                            onClick={() => void reviewEach(s)}
                          >
                            {t("librarySharing.peer.reviewEachUpdate")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                            aria-label={t("librarySharing.peer.applyUpdatesLabel", { title: s.title || s.owner_item_id })}
                            data-testid="peer-library-mode"
                            disabled={busy}
                            onClick={(e) => setConfirm({ what: "auto", item: s, from: e.currentTarget })}
                          >
                            {t("librarySharing.peer.applyAuto")}
                          </button>
                        )}
                        <button
                          type="button"
                          className={`${btn.ghost} ${btn.compact} ${own.rowAction}`}
                          aria-label={t("librarySharing.peer.stopLabel", { title: s.title || s.owner_item_id })}
                          disabled={busy}
                          onClick={(e) => setConfirm({ what: "stop", item: s, from: e.currentTarget })}
                        >
                          {t("librarySharing.common.stop")}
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
              {t("librarySharing.peer.notOwner", { product: brand.name })}
            </p>
          )}
        </section>
        {error && (
          <p className="nj-error" role="alert">
            {said(t, error)}
          </p>
        )}
      </div>
      {confirm && (
        <PlaybookDialog
          tag={
            confirm.what === "revoke"
              ? t("librarySharing.peer.tagRevoke")
              : confirm.what === "edits"
                ? t("librarySharing.peer.tagEdits")
                : confirm.what === "auto"
                  ? t("librarySharing.peer.tagAuto")
                  : t("librarySharing.common.stop")
          }
          title={
            confirm.what === "revoke"
              ? t("librarySharing.peer.revokeTitle", { title: confirm.grant.title || confirm.grant.id, peer: peerName })
              : confirm.what === "edits"
                ? t("librarySharing.peer.editsTitle", { peer: peerName, title: confirm.grant.title || confirm.grant.id })
                : confirm.what === "auto"
                ? t("librarySharing.peer.autoTitle", {
                    peer: peerName,
                    title: confirm.item.title || confirm.item.owner_item_id,
                  })
                : t("librarySharing.common.stopTitle", { title: confirm.item.title || confirm.item.owner_item_id })
          }
          danger={confirm.what === "revoke" || confirm.what === "stop"}
          busy={busy}
          returnFocusTo={confirm.from}
          confirmLabel={
            confirm.what === "revoke"
              ? t("librarySharing.common.revoke")
              : confirm.what === "auto" || confirm.what === "edits"
                ? t("librarySharing.peer.applyAutoConfirm")
                : t("librarySharing.common.stop")
          }
          onCancel={() => setConfirm(null)}
          onConfirm={() => void decide()}
        >
          <p>
            {confirm.what === "edits"
              ? t("librarySharing.peer.editsBody", {
                  peer: peerName,
                  noun: kindLabel(confirm.grant.kind).toLowerCase(),
                })
              : confirm.what === "revoke"
              ? confirm.grant.along
                ? t("librarySharing.peer.revokeBodyAlong", {
                    peer: peerName,
                    noun: kindLabel(confirm.grant.kind).toLowerCase(),
                    along: alongText(confirm.grant.along).slice(2),
                  })
                : t("librarySharing.peer.revokeBody", { peer: peerName })
              : confirm.what === "auto"
                ? t("librarySharing.peer.autoBody", { peer: peerName })
                : t("librarySharing.common.stopBody", {
                    noun: kindLabel(confirm.item.kind).toLowerCase(),
                    peer: peerName,
                  })}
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
