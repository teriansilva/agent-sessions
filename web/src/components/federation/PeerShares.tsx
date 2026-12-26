import { useCallback, useEffect, useId, useState } from "react";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  grantRowState,
  levelLabel,
  shortDate,
  type FederationGrant,
  type RemoteShare,
} from "../../lib/federation";
import { Disclosure } from "../hud/Controls";
import btn from "../ui/actionButton.module.css";
import styles from "./Peers.module.css";
import { useAnswerFence } from "./useAnswerFence";
import { LeaveButton } from "./LeaveButton";
import { useLeaveShare } from "./useLeaveShare";

/** What is shared with one peer, and what it shares with this instance (#2055), under its row in
 *  Settings → Peers. Collapsed, the row shows the two counts.
 *
 *  - **Shared with <peer>**: this instance's live grants to it (`GET /api/federation/grants
 *    ?peer=`), each with Revoke. Revoking ends that one share at once.
 *  - **Shared by <peer>**: what it shares here, from the same list the session list shows, each
 *    with Leave (#2201): this instance gives that one share up, and it ends on both instances
 *    (`useLeaveShare`, the action the shared session's own header uses). The other operator
 *    still decides everything else about it: how long it stays shared, and what it allows. */
export function PeerShares({
  peerId,
  peerName,
  remote,
}: {
  peerId: string;
  peerName: string;
  /** Everything peers share with this instance; this component shows this peer's part. */
  remote: readonly RemoteShare[];
}) {
  const t = useT();
  const [grants, setGrants] = useState<FederationGrant[] | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const outId = useId();
  const inId = useId();
  // An answer applies only while this list is shown for the peer it was asked for. Declared
  // before the loading effect, so it is armed when that runs (StrictMode replay included).
  const ticket = useAnswerFence(peerId);
  // Leave, for what this peer shares here. When the row left with its share, focus goes to
  // the list's own heading.
  const leaving = useLeaveShare(undefined, `[id="${inId}"]`);

  const load = useCallback(() => {
    const current = ticket();
    return api.federationGrantsToPeer(peerId).then(
      (r) => {
        if (current()) setGrants(Array.isArray(r?.grants) ? r.grants : []);
      },
      () => {
        // The counts stay as they were; a first read that failed counts nothing.
        if (current()) setGrants((prev) => prev ?? []);
      },
    );
  }, [peerId, ticket]);
  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (grant: FederationGrant) => {
    if (busy) return;
    const current = ticket();
    setBusy(grant.grant_id);
    setError(null);
    try {
      await api.revokeFederationGrant(grant.grant_id);
    } catch (e) {
      if (current())
        setError(e instanceof ApiError && e.message ? e.message : keep("peers.common.revokeShareFailed"));
    } finally {
      await load();
      if (current()) setBusy(null);
    }
  };

  const out = grants ?? [];
  const received = remote.filter((r) => r.peer_id === peerId);

  return (
    <Disclosure
      className={styles.shares}
      testId="peer-shares"
      summary={
        <span data-testid="peer-shares-counts">
          {rich(
            t(
              "peers.peerShares.counts",
              protect({ shared: String(out.length), received: String(received.length) }),
            ),
            [(s) => <b>{s}</b>],
          )}
        </span>
      }
    >
      <div className={styles.sharesBody}>
        <section aria-labelledby={outId} data-testid="peer-shares-out">
          <h4 id={outId} className={styles.sharesHead}>
            {t("peers.peerShares.outHead", { name: peerName, n: String(out.length) })}
          </h4>
          {out.length === 0 ? (
            <p className={styles.rowMeta}>{t("peers.peerShares.outEmpty", { name: peerName })}</p>
          ) : (
            <ul className={styles.grants}>
              {out.map((g) => {
                const row = grantRowState(g, "session");
                return (
                  <li key={g.grant_id} className={styles.grant} data-testid="peer-grant">
                    <span className={styles.grantMain}>
                      <span className={styles.grantTitle}>{row.title}</span>
                      <span className={styles.level}>{row.level}</span>
                      <span className={styles.grantMeta}>{row.until}</span>
                    </span>
                    <button
                      type="button"
                      className={`${btn.danger} ${btn.compact} ${styles.grantRevoke}`}
                      aria-label={t("peers.peerShares.revokeAria", { title: row.title, name: peerName })}
                      disabled={busy !== null}
                      onClick={() => void revoke(g)}
                    >
                      {busy === g.grant_id ? t("peers.common.revoking") : t("peers.common.revoke")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {error && (
            <p className="nj-error" role="alert">
              {said(t, error)}
            </p>
          )}
        </section>
        <section aria-labelledby={inId} data-testid="peer-shares-in">
          <h4 id={inId} className={styles.sharesHead} tabIndex={-1}>
            {t("peers.peerShares.inHead", { name: peerName, n: String(received.length) })}
          </h4>
          {received.length === 0 ? (
            <p className={styles.rowMeta}>{t("peers.peerShares.inEmpty", { name: peerName })}</p>
          ) : (
            <>
              <ul className={styles.grants}>
                {received.map((r) => (
                  <li key={r.grant_id} className={styles.grant} data-testid="peer-received">
                    <span className={styles.grantMain}>
                      <span className={styles.grantTitle}>{r.title || t("peers.common.untitled")}</span>
                      <span className={styles.level}>{levelLabel(r.level)}</span>
                      <span className={styles.grantMeta}>{t("peers.frame.until", { date: shortDate(r.expires_at) })}</span>
                    </span>
                    <LeaveButton share={r} onLeave={leaving.open} className={styles.grantRevoke} />
                  </li>
                ))}
              </ul>
              <p className={styles.rowMeta} data-testid="peer-shares-readonly">
                {t("peers.peerShares.readonly", { name: peerName })}
              </p>
            </>
          )}
          {leaving.dialog}
        </section>
      </div>
    </Disclosure>
  );
}
