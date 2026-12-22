import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  Suspense,
  type FormEvent,
  type ReactNode,
} from "react";
import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  formatCountdown,
  groupCode,
  groupPeerId,
  inviteCardKind,
  pairingCardKind,
  peerRowState,
  pollInterval,
  reachableLabel,
  settledMessage,
  trackPairings,
  INVITE_EXPIRED,
  INVITE_GONE,
  type CreatedInvite,
  type FederationPeer,
  type FederationState,
  type TrackedPairing,
} from "../../lib/federation";
import { nowSeconds } from "../../lib/shareFormat";
import { Loader } from "../hud/Loader";
import { Led, Readout, Stamp, type LedTone } from "../hud/Meters";
import { Callsign, Panel, type PanelTone } from "../hud/Panel";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import btn from "../ui/actionButton.module.css";
import styles from "./Peers.module.css";
import { qrShape } from "./qr";
import { PeerShares } from "./PeerShares";
import { PeerLibraryShares } from "../librarySharing/lazySheets";
import { useLibraryShared } from "../librarySharing/useLibraryShared";
import { useRemoteShares } from "../../app/remoteShares";
import { peerReposLine } from "../artifacts/remoteRepoModel";
import type { RemoteRepo, RepoGrant } from "../../types/remoteRepos";

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

function PeerId({ id }: { id: string }) {
  return (
    <span className={styles.peerId} data-testid="peer-id">
      {groupPeerId(id).map((g, i) => (
        <span key={i}>{g}</span>
      ))}
    </span>
  );
}

function Notice({
  tone,
  led,
  head,
  role = "note",
  id,
  testId,
  children,
}: {
  tone?: "warn" | "down" | "ok";
  led: LedTone;
  head: string;
  role?: "note" | "status" | "alert";
  id?: string;
  testId?: string;
  children: ReactNode;
}) {
  const toneCls =
    tone === "warn"
      ? styles.noticeWarn
      : tone === "down"
        ? styles.noticeDown
        : tone === "ok"
          ? styles.noticeOk
          : "";
  return (
    <div className={`${styles.notice} ${toneCls}`.trim()} role={role} id={id} data-testid={testId}>
      <span className={styles.noticeHead}>
        <Led tone={led} />
        {head}
      </span>
      {children}
    </div>
  );
}

/** One card of the page: the quiet armour panel under a callsign heading. `arrive` moves focus to
 *  the heading when the card mounts, for the flow cards that replace the control that had focus
 *  (never to a button: the operator must choose **They match**, not find it under their thumb). */
function Card({
  title,
  value,
  tone = "quiet",
  arrive = false,
  testId,
  children,
}: {
  title: string;
  value?: ReactNode;
  tone?: PanelTone;
  arrive?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  const id = useId();
  const head = useRef<HTMLDivElement>(null);
  // On mount only (`arrive` never changes for a card): a card that changes state in place keeps
  // the focus where the operator put it.
  useEffect(() => {
    if (arrive) head.current?.focus();
  }, [arrive]);
  return (
    <Panel tone={tone} className={styles.card} aria-labelledby={id} data-testid={testId}>
      <div className={styles.pad}>
        <div className={styles.head} ref={head} tabIndex={arrive ? -1 : undefined}>
          <Callsign as="h2" id={id} title={title} value={value} className={styles.callsign} />
        </div>
        {children}
      </div>
    </Panel>
  );
}

function InviteQr({ text }: { text: string }) {
  const t = useT();
  const shape = useMemo(() => qrShape(text), [text]);
  if (!shape) return null;
  return (
    <svg
      className={styles.qr}
      viewBox={`0 0 ${shape.size} ${shape.size}`}
      role="img"
      aria-label={t("peers.settings.qrAria")}
      shapeRendering="crispEdges"
      data-testid="invite-qr"
    >
      <rect className={styles.qrGround} width={shape.size} height={shape.size} />
      <path d={shape.path} />
    </svg>
  );
}

/** Settings → Peers (#1246 P2, #2052): pair this BattleLab with another one, see the instances it
 *  is paired with, and rename or revoke them. The UI of `GET /api/federation` and its writes
 *  (docs/invariants/federation.md).
 *
 *  - **One read.** Everything on the page is that read, re-read every 2 s while an invite or a
 *    pairing is open (the OTHER operator's action changes it), every 15 s otherwise, and not at all
 *    while the page is hidden.
 *  - **The invite is a short-lived secret.** It lives in this component's state only: never in
 *    storage, never in a URL, never logged. Leaving the page drops it.
 *  - **The pairing card is the server's state**, never a guess: an open pairing that a read no
 *    longer lists is shown as no longer open, with what the peer list says about its instance.
 *  - **What it says about this instance** is what the read carries (name, peer id, how it is
 *    reachable). It never derives an address from the browser's own location. */
export function PeersSettings() {
  const t = useT();
  const brand = useBrand();
  const [data, setData] = useState<FederationState | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [invite, setInvite] = useState<CreatedInvite | null>(null);
  const [inviteEnd, setInviteEnd] = useState<"expired" | "gone" | null>(null);
  const [tracked, setTracked] = useState<TrackedPairing[]>([]);
  const [paired, setPaired] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, Said>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [paste, setPaste] = useState("");
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const [renaming, setRenaming] = useState<{ peerId: string; value: string } | null>(null);
  const [revoking, setRevoking] = useState<{
    peer: FederationPeer;
    verb: "revoke" | "remove";
    from: HTMLElement | null;
  } | null>(null);
  const [now, setNow] = useState(nowSeconds);
  // What peers share with this instance (#2055): the same read the session list shows.
  const remote = useRemoteShares();
  // Library items peers share with this instance (#2128): one read for every peer's card.
  const library = useLibraryShared();
  // Shared artifact repositories (#2347 P2), both ways: one read each, for every peer's line. A
  // failed read or an answer of another shape (federation off, an older server) just leaves the
  // line out: it never takes the page down.
  const [repoGrants, setRepoGrants] = useState<RepoGrant[]>([]);
  const [peerRepos, setPeerRepos] = useState<RemoteRepo[]>([]);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => api.repoAccess())
      .then(
        (r) => live && setRepoGrants(Array.isArray(r?.grants) ? r.grants : []),
        () => {},
      );
    Promise.resolve()
      .then(() => api.remoteRepos())
      .then(
        (r) => live && setPeerRepos(Array.isArray(r?.repositories) ? r.repositories : []),
        () => {},
      );
    return () => {
      live = false;
    };
  }, []);

  // The same values as refs, for the read path: it must fold a read into the LATEST followed
  // pairings and invite without being re-created (and so restarting the poll) on every change.
  const trackedRef = useRef<TrackedPairing[]>([]);
  const inviteRef = useRef<CreatedInvite | null>(null);
  const alive = useRef(true);
  // Bumped by every finished write. A read that started before it is dropped: it may not list the
  // invite or pairing the write just made, and would show them as gone.
  const epoch = useRef(0);
  const focusAfter = useRef<string | null>(null);
  const inviteCode = useRef<HTMLElement>(null);

  const follow = useCallback((next: TrackedPairing[]) => {
    trackedRef.current = next;
    setTracked(next);
  }, []);
  const holdInvite = useCallback((next: CreatedInvite | null) => {
    inviteRef.current = next;
    setInvite(next);
    setCopied(null);
  }, []);
  const setError = useCallback((key: string, text: Said | null) => {
    setErrors((prev) => {
      const { [key]: _old, ...rest } = prev;
      void _old;
      return text ? { ...rest, [key]: text } : rest;
    });
  }, []);

  const apply = useCallback(
    (state: FederationState) => {
      const nowS = nowSeconds();
      let next = trackPairings(trackedRef.current, state.pairings, state.peers);
      const held = inviteRef.current;
      if (held) {
        const kind = inviteCardKind(held, state, nowS);
        if (kind === "taken") {
          // The other instance used it: the pairing carries the invite's id. Follow it whatever
          // state it is already in.
          const taken = state.pairings.find((p) => p.id === held.id);
          if (taken && !next.some((p) => p.id === taken.id)) next = [...next, taken];
          holdInvite(null);
        } else if (kind !== "open") {
          holdInvite(null);
          setInviteEnd(kind);
        }
      }
      const done = next.filter((p) => p.state === "done" && !p.gone);
      if (done.length) {
        // Stored on both sides: the peer is in the list now, and the card has nothing left to say.
        setPaired(done[done.length - 1].name);
        next = next.filter((p) => !(p.state === "done" && !p.gone));
      }
      follow(next);
      setData(state);
      setNow(nowS);
      setLoadError(null);
    },
    [follow, holdInvite],
  );

  const reload = useCallback(async () => {
    const at = epoch.current;
    try {
      const state = await api.federation();
      if (alive.current && at === epoch.current) apply(state);
    } catch (e) {
      if (alive.current && at === epoch.current) setLoadError(message(e, keep("peers.settings.loadFailed")));
    }
  }, [apply]);

  useEffect(() => {
    alive.current = true;
    void reload();
    return () => {
      alive.current = false;
    };
  }, [reload]);

  // The poll. Fast only while the other operator can change something; silent while hidden; one
  // immediate read when the page comes back.
  const interval = pollInterval(invite !== null, tracked);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const arm = () => {
      timer = setTimeout(async () => {
        if (!document.hidden) await reload();
        if (!stopped) arm();
      }, interval);
    };
    arm();
    const onVisible = () => {
      if (!document.hidden) void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [interval, reload]);

  // The invite's countdown, once a second while one is shown. At zero the card says so at once;
  // the server drops the invite by itself.
  useEffect(() => {
    if (!invite) return;
    const tick = setInterval(() => {
      const nowS = nowSeconds();
      setNow(nowS);
      if (nowS >= invite.expires_at) {
        holdInvite(null);
        setInviteEnd("expired");
      }
    }, 1000);
    return () => clearInterval(tick);
  }, [invite, holdInvite]);

  // Focus returns to a row's own action when its inline rename closes.
  useEffect(() => {
    const key = focusAfter.current;
    if (!key || renaming) return;
    focusAfter.current = null;
    document.querySelector<HTMLElement>(`[data-peer-rename="${key}"]`)?.focus();
  }, [renaming]);

  /** Run one write. Its failure is shown beside the control that caused it (`errorKey`), in the
   *  server's own words; either way the page re-reads, so a refusal that changes what this process
   *  may do (`409 not_owner`) turns the panel read-only on that read. */
  async function write<T>(
    key: string,
    errorKey: string,
    fallback: Said,
    run: () => Promise<T>,
    onOk: (result: T) => void,
  ): Promise<boolean> {
    setBusy(key);
    setError(errorKey, null);
    let ok = false;
    try {
      const result = await run();
      epoch.current++;
      if (alive.current) onOk(result);
      ok = true;
    } catch (e) {
      epoch.current++;
      if (alive.current) setError(errorKey, message(e, fallback));
    }
    if (alive.current) {
      setBusy(null);
      await reload();
    }
    return ok;
  }

  const createInvite = () =>
    write("create", "create", keep("peers.settings.createFailed"), api.createFederationInvite, (made) => {
      holdInvite(made);
      setInviteEnd(null);
      setPaired(null);
      setNow(nowSeconds());
    });

  const withdrawInvite = (held: CreatedInvite) =>
    write(
      "withdraw",
      "invite",
      keep("peers.settings.withdrawFailed"),
      () => api.withdrawFederationInvite(held.id),
      (state) => {
        holdInvite(null);
        apply(state);
      },
    );

  const acceptInvite = (e: FormEvent) => {
    e.preventDefault();
    const text = paste.trim();
    if (!text) return;
    void write(
      "accept",
      "accept",
      keep("peers.settings.acceptFailed"),
      () => api.acceptFederationInvite(text),
      (pairing) => {
        follow([...trackedRef.current.filter((p) => p.id !== pairing.id), pairing]);
        setPaste("");
        setInviteEnd(null);
        setPaired(null);
      },
    );
  };

  const confirmPairing = (id: string) =>
    write(
      `confirm:${id}`,
      `pairing:${id}`,
      keep("peers.settings.confirmFailed"),
      () => api.confirmFederationPairing(id),
      (pairing) => follow(trackedRef.current.map((p) => (p.id === id ? pairing : p))),
    );

  const dismissPairing = useCallback(
    (id: string) => {
      follow(trackedRef.current.filter((p) => p.id !== id));
      setError(`pairing:${id}`, null);
    },
    [follow, setError],
  );

  const denyPairing = (id: string) =>
    write(
      `deny:${id}`,
      `pairing:${id}`,
      keep("peers.settings.denyFailed"),
      () => api.denyFederationPairing(id),
      // Cancelled here, by this operator: there is nothing to tell them, so the card just leaves.
      () => dismissPairing(id),
    );

  const saveRename = (e: FormEvent) => {
    e.preventDefault();
    if (!renaming) return;
    const { peerId, value } = renaming;
    void write(
      `rename:${peerId}`,
      `rename:${peerId}`,
      keep("peers.settings.renameFailed"),
      () => api.renameFederationPeer(peerId, value.trim()),
      (state) => {
        focusAfter.current = peerId;
        setRenaming(null);
        apply(state);
      },
    );
  };
  const cancelRename = () => {
    if (!renaming) return;
    setError(`rename:${renaming.peerId}`, null);
    focusAfter.current = renaming.peerId;
    setRenaming(null);
  };

  const revoke = (peer: FederationPeer) =>
    write(
      `revoke:${peer.peer_id}`,
      "revoke",
      keep("peers.settings.revokeFailed"),
      () => api.revokeFederationPeer(peer.peer_id),
      (state) => {
        setRevoking(null);
        apply(state);
      },
    );

  const copyInvite = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("ok");
    } catch {
      // No clipboard here (an insecure origin, a denied permission): select the string instead.
      const el = inviteCode.current;
      if (el) window.getSelection()?.selectAllChildren(el);
      setCopied("failed");
    }
  };

  if (!data) {
    return (
      <Card title={t("peers.settings.title")} testId="peers-settings">
        {loadError ? (
          <p className="nj-error" role="alert">
            {said(t, loadError)}
          </p>
        ) : (
          <Loader kind="skeleton" label={t("peers.settings.loading")} />
        )}
      </Card>
    );
  }

  const owner = data.owner;
  const reachable = reachableLabel(data.self.reachable_by);
  const noAddress = owner && !reachable;
  const flowOpen = invite !== null || inviteEnd !== null || tracked.length > 0;
  const startAgain = () => {
    setInviteEnd(null);
    setError("invite", null);
  };

  return (
    <div data-testid="peers-settings" data-owner={owner ? "yes" : "no"}>
      {loadError && (
        <p className="nj-error" role="alert">
          {said(t, loadError)}
        </p>
      )}

      <Card title={t("peers.self.title")} value={data.self.name} testId="peers-self">
        <dl className={styles.kv}>
          <dt>{t("peers.self.name")}</dt>
          <dd>{data.self.name}</dd>
          <dt>{t("peers.self.peerId")}</dt>
          <dd>
            <PeerId id={data.self.peer_id} />
          </dd>
          <dt>{t("peers.self.reachable")}</dt>
          <dd data-testid="peers-reachable">
            <span className={styles.state}>
              <Led tone={reachable ? "up" : "att"} />
              {reachable ?? <span className={styles.wordWarn}>{t("peers.self.noAddress")}</span>}
            </span>
          </dd>
        </dl>
      </Card>

      <Card title={t("peers.list.title")} value={data.peers.length} testId="peers-list">
        {!owner && (
          <Notice led="idle" head={t("peers.list.pairingElsewhere")} testId="peers-not-owner">
            {t("peers.list.notOwner", { product: brand.name })}
          </Notice>
        )}
        {paired !== null && (
          <Notice tone="ok" led="up" head={t("peers.list.paired")} role="status" testId="peers-paired">
            {paired ? t("peers.list.pairedNamed", { name: paired }) : t("peers.list.pairedUnnamed")}
          </Notice>
        )}
        {data.peers.length === 0 ? (
          <div className={styles.empty}>
            <b>{t("peers.list.emptyHead")}</b>
            <p className={styles.rowMeta}>{t("peers.list.emptyBody")}</p>
          </div>
        ) : (
          <>
          <p className={`${styles.rowMeta} ${styles.listLede}`}>{t("peers.list.lede")}</p>
          <ul className={styles.rows}>
            {data.peers.map((peer) => {
              const row = peerRowState(peer, owner, now);
              const editing = renaming?.peerId === peer.peer_id;
              const renameError = errors[`rename:${peer.peer_id}`];
              // The verb that ends trust: "Remove" for a peer that removed this instance, else "Revoke".
              const removes = row.kind === "refused";
              if (editing)
                return (
                  <li
                    key={peer.peer_id}
                    className={`${styles.row} ${styles.rowEditing}`}
                    data-testid="peer-row"
                    data-peer={peer.peer_id}
                    data-state={row.kind}
                  >
                    <form className={styles.rowMain} onSubmit={saveRename}>
                      <label className={`nj-label ${styles.fieldLabel}`} htmlFor={`rn-${peer.peer_id}`}>
                        {t("peers.rename.label")}
                      </label>
                      <div className={styles.rename}>
                        <input
                          id={`rn-${peer.peer_id}`}
                          className="nj-field"
                          type="text"
                          value={renaming.value}
                          maxLength={64}
                          autoComplete="off"
                          autoFocus
                          aria-describedby={`rn-hint-${peer.peer_id}`}
                          aria-invalid={renameError ? true : undefined}
                          onChange={(e) => setRenaming({ peerId: peer.peer_id, value: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              cancelRename();
                            }
                          }}
                        />
                        <button
                          type="submit"
                          className={`${btn.primary} ${btn.compact}`}
                          disabled={busy !== null || !renaming.value.trim()}
                        >
                          {t("peers.common.save")}
                        </button>
                        <button
                          type="button"
                          className={`${btn.ghost} ${btn.compact}`}
                          onClick={cancelRename}
                        >
                          {t("peers.common.cancel")}
                        </button>
                      </div>
                      {renameError && (
                        <p className="nj-error" role="alert">
                          {said(t, renameError)}
                        </p>
                      )}
                      <PeerId id={peer.peer_id} />
                      <span className={styles.rowMeta} id={`rn-hint-${peer.peer_id}`}>
                        {t("peers.rename.hint")}
                      </span>
                    </form>
                  </li>
                );
              return (
                <li
                  key={peer.peer_id}
                  className={`${styles.row} ${styles.rowShares} ${row.kind === "revoked" ? styles.revoked : ""}`.trim()}
                  data-testid="peer-row"
                  data-peer={peer.peer_id}
                  data-state={row.kind}
                >
                  <div className={styles.rowMain}>
                    <div className={styles.rowTop}>
                      <span className={styles.rowTitle}>{peer.name}</span>
                      {row.kind === "revoked" ? (
                        <Stamp>{t("peers.row.revoked")}</Stamp>
                      ) : (
                        <span className={`${styles.state} ${styles.rowMeta}`} data-testid="peer-state">
                          <Led tone={row.led} />
                          <span
                            className={
                              row.kind === "connected"
                                ? styles.wordOk
                                : row.kind === "refused"
                                  ? styles.wordWarn
                                  : undefined
                            }
                          >
                            {row.word}
                          </span>
                        </span>
                      )}
                    </div>
                    <PeerId id={peer.peer_id} />
                    {row.kind === "revoked" && (
                      <span className={styles.rowMeta}>{t("peers.row.revokedHint")}</span>
                    )}
                    {row.kind === "refused" && (
                      <span className={styles.rowMeta}>{t("peers.row.refusedHint")}</span>
                    )}
                    {(row.kind === "connected" || row.kind === "offline") &&
                      peer.reachable_by.length > 0 && (
                        <span className={styles.rowMeta}>
                          {t("peers.row.reachableBy", { list: peer.reachable_by.join(", ") })}
                        </span>
                      )}
                    {peer.state === "trusted" &&
                      (() => {
                        const line = peerReposLine(peer.peer_id, repoGrants, peerRepos);
                        return line ? (
                          <span className={styles.rowMeta} data-testid="peer-repos">
                            {line}
                          </span>
                        ) : null;
                      })()}
                  </div>
                  {row.revokeLabel && (
                    <div className={styles.rowActions} data-testid="peer-actions">
                      {row.canRename && (
                        <button
                          type="button"
                          className={`${btn.ghost} ${btn.compact}`}
                          data-peer-rename={peer.peer_id}
                          aria-label={t("peers.row.renameAria", { name: peer.name })}
                          onClick={() => setRenaming({ peerId: peer.peer_id, value: peer.name })}
                        >
                          {t("peers.row.rename")}
                        </button>
                      )}
                      <button
                        type="button"
                        className={`${btn.danger} ${btn.compact}`}
                        aria-label={
                          removes
                            ? t("peers.row.removeAria", { name: peer.name })
                            : t("peers.row.revokeAria", { name: peer.name })
                        }
                        onClick={(e) => {
                          setError("revoke", null);
                          setRevoking({ peer, verb: removes ? "remove" : "revoke", from: e.currentTarget });
                        }}
                      >
                        {removes ? t("peers.row.remove") : t("peers.common.revoke")}
                      </button>
                    </div>
                  )}
                  {/* #2055: what is shared with this peer and by it. A revoked peer has no
                      shares in either direction (its revoke ended them). */}
                  {peer.state === "trusted" && (
                    <PeerShares peerId={peer.peer_id} peerName={peer.name} remote={remote} />
                  )}
                  {/* #2128: Library items shared with this peer and by it. */}
                  {peer.state === "trusted" && (
                    <Suspense fallback={null}>
                      <PeerLibraryShares
                        peerId={peer.peer_id}
                        peerName={peer.name}
                        owner={owner}
                        shared={library.data?.shared ?? []}
                        onChanged={() => void library.reload()}
                      />
                    </Suspense>
                  )}
                </li>
              );
            })}
          </ul>
          </>
        )}
      </Card>

      {invite && (
        <Card title={t("peers.invite.title")} value={t("peers.invite.oneTime")} arrive testId="peers-invite">
          <div className={styles.flow}>
            <div className={styles.invite}>
              <code ref={inviteCode} data-testid="invite-string">
                {invite.invite}
              </code>
              <button
                type="button"
                className={`${btn.ghost} ${btn.compact}`}
                onClick={() => void copyInvite(invite.invite)}
              >
                {copied === "ok" ? t("peers.invite.copied") : t("peers.invite.copy")}
              </button>
            </div>
            {copied === "failed" && (
              <p className="nj-hint" role="status">
                {t("peers.invite.copyFailed")}
              </p>
            )}
            <InviteQr text={invite.invite} />
            <p className={`${styles.state} ${styles.countdown}`} data-testid="invite-countdown">
              <Led />
              <span>
                {rich(t("peers.invite.valid", protect({ time: formatCountdown(invite.expires_at, now) })), [
                  (s) => <b>{s}</b>,
                ])}
              </span>
            </p>
            <p className={styles.lede}>{t("peers.invite.send")}</p>
            {errors.invite && (
              <p className="nj-error" role="alert">
                {said(t, errors.invite)}
              </p>
            )}
            <div className={styles.actions}>
              <button
                type="button"
                className={btn.ghost}
                disabled={busy !== null}
                onClick={() => void withdrawInvite(invite)}
              >
                {busy === "withdraw" ? t("peers.common.withdrawing") : t("peers.common.withdraw")}
              </button>
            </div>
          </div>
        </Card>
      )}

      {inviteEnd && (
        <Card title={t("peers.invite.title")} arrive testId="peers-invite-ended">
          <div className={styles.flow}>
            <Notice
              led="idle"
              head={inviteEnd === "expired" ? t("peers.state.expired") : t("peers.state.gone")}
              role="status"
            >
              {inviteEnd === "expired"
                ? INVITE_EXPIRED
                : INVITE_GONE}
            </Notice>
            {errors.invite && (
              <p className="nj-error" role="alert">
                {said(t, errors.invite)}
              </p>
            )}
            <div className={styles.actions}>
              <button type="button" className={btn.ghost} onClick={startAgain}>
                {owner ? t("peers.state.startAgain") : t("peers.state.dismiss")}
              </button>
            </div>
          </div>
        </Card>
      )}

      {tracked.map((p) => {
        const kind = pairingCardKind(p);
        const error = errors[`pairing:${p.id}`];
        const acting = busy === `confirm:${p.id}` || busy === `deny:${p.id}`;
        if (kind === "dialing")
          return (
            <Card key={p.id} title={t("peers.pair.acceptHead")} arrive testId="peers-pairing">
              <div className={styles.flow} data-state={kind}>
                <Loader kind="acquire" label={t("peers.pairing.contacting")} />
                <p className={styles.lede}>{t("peers.pairing.nothingYet")}</p>
                {error && (
                  <p className="nj-error" role="alert">
                    {said(t, error)}
                  </p>
                )}
                <div className={styles.actions}>
                  <button
                    type="button"
                    className={btn.ghost}
                    disabled={acting}
                    onClick={() => void denyPairing(p.id)}
                  >
                    {t("peers.common.cancel")}
                  </button>
                </div>
              </div>
            </Card>
          );
        if (kind === "confirm" || kind === "waiting") {
          const groups = groupCode(p.code);
          return (
            <Card
              key={p.id}
              title={t("peers.pairing.compareTitle")}
              tone={kind === "confirm" ? "hero" : "quiet"}
              arrive
              testId="peers-pairing"
            >
              <div className={styles.flow} data-state={kind}>
                <div className={styles.codeWrap}>
                  <Readout
                    className={styles.code}
                    testId="pairing-code"
                    value={
                      <>
                        <span className="nj-sr-only">{`${t("peers.pairing.codeSr")} `}</span>
                        {groups.map((g, i) => (
                          <span key={i}>{g}</span>
                        ))}
                      </>
                    }
                  />
                </div>
                <p className={`${styles.lede} ${styles.strong}`}>{t("peers.pairing.compare")}</p>
                <dl className={`${styles.kv} ${styles.kvStacked}`}>
                  <dt>{t("peers.pairing.suggestedName")}</dt>
                  <dd data-testid="pairing-name">{p.name || t("peers.pairing.notSent")}</dd>
                  <dt>{t("peers.self.peerId")}</dt>
                  <dd>
                    <PeerId id={p.peer_id} />
                  </dd>
                </dl>
                {kind === "waiting" && (
                  <div className={styles.confirmed} role="status" data-testid="pairing-waiting">
                    <span className={styles.state}>
                      <Led tone="up" />
                      <span>
                        {rich(t("peers.pairing.confirmedHere"), [(s) => <b className={styles.wordOk}>{s}</b>])}
                      </span>
                    </span>
                    <Loader kind="steps" label={t("peers.pairing.nothingStored")} />
                  </div>
                )}
                {error && (
                  <p className="nj-error" role="alert">
                    {said(t, error)}
                  </p>
                )}
                <div className={styles.actions}>
                  {kind === "confirm" && (
                    <button
                      type="button"
                      className={btn.primary}
                      disabled={acting}
                      onClick={() => void confirmPairing(p.id)}
                    >
                      {t("peers.pairing.theyMatch")}
                    </button>
                  )}
                  <button
                    type="button"
                    className={btn.danger}
                    disabled={acting}
                    onClick={() => void denyPairing(p.id)}
                  >
                    {t("peers.pairing.cancel")}
                  </button>
                </div>
              </div>
            </Card>
          );
        }
        // Settled without a peer: failed (red, the one failure), or quietly over.
        const failed = kind === "failed";
        return (
          <Card key={p.id} title={t("peers.pairing.title")} arrive testId="peers-pairing">
            <div className={styles.flow} data-state={kind}>
              <Notice
                tone={failed ? "down" : undefined}
                led={failed ? "down" : "idle"}
                head={
                  failed
                    ? t("peers.pairing.failed")
                    : kind === "expired"
                      ? t("peers.state.expired")
                      : kind === "denied"
                        ? t("peers.pairing.cancelled")
                        : t("peers.state.gone")
                }
                role={failed ? "alert" : "status"}
                testId="pairing-settled"
              >
                {settledMessage(p)}
              </Notice>
              {kind === "gone" && error && (
                <p className="nj-error" role="alert">
                  {said(t, error)}
                </p>
              )}
              <div className={styles.actions}>
                {failed && owner && p.reverse && !noAddress && (
                  // The other instance can dial this one, so pairing the other way round works:
                  // the invite is made here and accepted there.
                  <button
                    type="button"
                    className={btn.primary}
                    disabled={busy !== null}
                    onClick={() => {
                      dismissPairing(p.id);
                      void createInvite();
                    }}
                  >
                    {busy === "create" ? t("peers.pair.creating") : t("peers.pairing.createHere")}
                  </button>
                )}
                <button type="button" className={btn.ghost} onClick={() => dismissPairing(p.id)}>
                  {!owner
                    ? t("peers.state.dismiss")
                    : failed
                      ? t("peers.common.tryAgain")
                      : kind === "gone"
                        ? t("peers.state.startAgain")
                        : t("peers.pairing.pairAgain")}
                </button>
              </div>
            </div>
          </Card>
        );
      })}

      {(!flowOpen || !owner) && (
        <Card title={t("peers.pair.title")} testId="peers-pair">
          <p className={styles.lede}>{t("peers.pair.lede", { product: brand.name })}</p>
          {noAddress && (
            <Notice
              tone="warn"
              led="att"
              head={t("peers.pair.noAddressHead")}
              id="peers-no-address"
              testId="peers-no-address"
            >
              {t("peers.pair.noAddress")}
            </Notice>
          )}
          <div className={styles.paths}>
            <div className={styles.path}>
              <h3>{t("peers.pair.createHead")}</h3>
              <p className={`nj-hint ${styles.pathHint}`}>{t("peers.pair.createHint")}</p>
              {errors.create && (
                <p className="nj-error" role="alert">
                  {said(t, errors.create)}
                </p>
              )}
              <button
                type="button"
                className={btn.primary}
                disabled={!owner || noAddress || busy !== null}
                aria-describedby={noAddress ? "peers-no-address" : undefined}
                onClick={() => void createInvite()}
              >
                {busy === "create" ? t("peers.pair.creating") : t("peers.pair.create")}
              </button>
            </div>
            <div className={styles.path}>
              <h3>{t("peers.pair.acceptHead")}</h3>
              <p className={`nj-hint ${styles.pathHint}`}>{t("peers.pair.acceptHint")}</p>
              <form className={styles.acceptForm} onSubmit={acceptInvite}>
                <label className={`nj-label ${styles.fieldLabel}`} htmlFor="peers-invite-in">
                  {t("peers.pair.inviteLabel")}
                </label>
                <div className={styles.fieldRow}>
                  <input
                    id="peers-invite-in"
                    className="nj-field is-mono"
                    type="text"
                    placeholder={t("peers.pair.placeholder")}
                    value={paste}
                    disabled={!owner}
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-invalid={errors.accept ? true : undefined}
                    aria-describedby={errors.accept ? "peers-accept-error" : undefined}
                    onChange={(e) => setPaste(e.target.value)}
                  />
                  <button
                    type="submit"
                    className={btn.primary}
                    disabled={!owner || busy !== null || !paste.trim()}
                  >
                    {busy === "accept" ? t("peers.pair.pairing") : t("peers.pair.pair")}
                  </button>
                </div>
                {errors.accept && (
                  <p className="nj-error" role="alert" id="peers-accept-error">
                    {said(t, errors.accept)}
                  </p>
                )}
              </form>
            </div>
          </div>
        </Card>
      )}

      {revoking && (
        <ConfirmDialog
          tag={revoking.verb === "remove" ? t("peers.revoke.tagRemove") : t("peers.revoke.tagRevoke")}
          title={
            revoking.verb === "remove"
              ? t("peers.revoke.titleRemove", { name: revoking.peer.name })
              : t("peers.revoke.titleRevoke", { name: revoking.peer.name })
          }
          confirmLabel={revoking.verb === "remove" ? t("peers.row.remove") : t("peers.common.revoke")}
          danger
          role="alertdialog"
          busy={busy === `revoke:${revoking.peer.peer_id}`}
          returnFocusTo={revoking.from}
          markers={{ dialog: { "data-testid": "peers-revoke-dialog" } }}
          onCancel={() => setRevoking(null)}
          onConfirm={() => void revoke(revoking.peer)}
        >
          <p>{t("peers.revoke.body")}</p>
          {errors.revoke && (
            <p className="nj-error" role="alert">
              {said(t, errors.revoke)}
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
