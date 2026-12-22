import { KeyRound, Lock, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  peerRowState,
  shareablePeers,
  shortDate,
  type FederationState,
} from "../../lib/federation";
import {
  ACCESS_TILES,
  LIBRARY_EXPIRIES,
  alongNote,
  canEdit,
  editNote,
  editOff,
  inputsNote,
  specialistNote,
  SECRETS_HEADLINE,
  SECRETS_LIMIT,
  kindLabel,
  secretsBody,
  whatTheyGet,
  type LibraryGrant,
  type LibraryKind,
  type LibraryPreview,
} from "../../lib/librarySharing";
import { nowSeconds } from "../../lib/shareFormat";
import { settingsPath } from "../../routes/settingsTabs";
import dlg from "../HudDialog.module.css";
import { Seg } from "../hud/Controls";
import { Led } from "../hud/Meters";
import { useFocusContainment } from "../pulse/useModalDrawer";
import btn from "../ui/actionButton.module.css";
import styles from "../federation/SharePeer.module.css";
import { useAnswerFence } from "../federation/useAnswerFence";
import own from "./librarySharing.module.css";

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** A refusal the share's scan or rules gave: shown as the reason nothing was shared. */
interface Refusal {
  code: string;
  detail: Said;
}

function refusalOf(e: unknown): Refusal | null {
  if (!(e instanceof ApiError) || e.status !== 422) return null;
  const record = e.record as { code?: unknown; detail?: unknown } | undefined;
  return {
    code: typeof record?.code === "string" ? record.code : "invalid",
    detail: e.message || keep("librarySharing.share.refusalDefault"),
  };
}

/** **Share with a peer…** for one Library item (#2128, board 1): give ONE paired instance a live,
 *  read-only copy of a skill, a playbook (with the skills its roles use) or a specialist (with the
 *  skills it pins, #2128 P4) and see or end who already has it.
 *
 *  - Access is **Use** (the default) or **Edit** (#2128 P3): the peer can also propose changes,
 *    and each one waits for this operator's review unless they opt into applying them. A
 *    specialist is shared to use only, and the peer chooses what it runs on.
 *  - **Expires** opens on **Never**: a sync that silently stops is what this replaces.
 *  - **Goes along** lists the item and its closure from the server's preview, which runs the same
 *    credential scan a share does. A scan hit names the place, never the value, and Share stays
 *    off; nothing left this instance.
 *  - The secrets statement is always visible, with its limit (Goal 5).
 *
 *  It sits on the session share dialog's chrome (`SharePeer.module.css`, #2055), so the two read
 *  as one feature; on a phone the body scrolls over a pinned action row. */
export function LibraryShareDialog({
  kind,
  id,
  title,
  onClose,
  returnFocusTo,
}: {
  kind: LibraryKind;
  id: string;
  title: string;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [fed, setFed] = useState<FederationState | null>(null);
  const [preview, setPreview] = useState<LibraryPreview | null>(null);
  const [refused, setRefused] = useState<Refusal | null>(null);
  const [grants, setGrants] = useState<LibraryGrant[] | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [level, setLevel] = useState<"use" | "edit">("use");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [done, setDone] = useState<Said | null>(null);
  const [now] = useState(nowSeconds);
  const ticket = useAnswerFence(`${kind}:${id}`);

  const loadGrants = useCallback(() => {
    const current = ticket();
    return api.libraryGrants().then(
      (r) => {
        if (!current()) return;
        const rows = Array.isArray(r?.grants) ? r.grants : [];
        setGrants(rows.filter((g) => g.kind === kind && g.id === id && g.state === "live"));
      },
      (e: unknown) => {
        if (current()) setLoadError(message(e, keep("librarySharing.share.loadGrantsFailed")));
      },
    );
  }, [kind, id, ticket]);

  useEffect(() => {
    const current = ticket();
    api.federation().then(
      (state) => {
        if (current()) setFed(state);
      },
      (e: unknown) => {
        if (current()) setLoadError(message(e, keep("librarySharing.share.loadPeersFailed")));
      },
    );
    api.libraryPreview(kind, id).then(
      (p) => {
        if (current()) setPreview(p);
      },
      (e: unknown) => {
        if (!current()) return;
        const r = refusalOf(e);
        if (r) setRefused(r);
        else setLoadError(message(e, keep("librarySharing.share.loadPreviewFailed")));
      },
    );
    void loadGrants();
  }, [kind, id, loadGrants, ticket]);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useFocusContainment({ active: true, panelRef: dialogRef });
  useEffect(() => () => returnFocusTo?.focus?.(), [returnFocusTo]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const peers = fed ? shareablePeers(fed.peers) : null;
  const chosen = peers?.find((p) => p.peer_id === picked) ?? peers?.[0] ?? null;
  const live = grants ?? [];
  const existing = chosen ? live.find((g) => g.peer_id === chosen.peer_id) : undefined;
  const items = preview?.items ?? [];
  const none = peers !== null && peers.length === 0;
  const canShare =
    !!chosen && !!preview && !refused && !existing && grants !== null && busy === null;

  const share = async () => {
    if (!chosen || !canShare) return;
    const current = ticket();
    setBusy("share");
    setError(null);
    setDone(null);
    try {
      await api.createLibraryGrant({ kind, id, peer_id: chosen.peer_id, expires_in: seconds, level });
      if (current())
        setDone(
          keep("librarySharing.share.done", {
            name: chosen.name,
            access: ACCESS_TILES[level].name,
            expiry:
              seconds === null
                ? keep("librarySharing.share.noExpiry")
                : keep("librarySharing.share.until", { date: shortDate(nowSeconds() + seconds) }),
          }),
        );
    } catch (e) {
      if (!current()) return;
      const r = refusalOf(e);
      if (r?.code === "refused") setRefused(r);
      else setError(message(e, keep("librarySharing.share.shareFailed")));
    } finally {
      await loadGrants();
      if (current()) setBusy(null);
    }
  };

  const revoke = async (grant: LibraryGrant) => {
    if (busy) return;
    const current = ticket();
    setBusy(grant.grant_id);
    setError(null);
    setDone(null);
    try {
      await api.revokeLibraryGrant(grant.grant_id);
    } catch (e) {
      if (current()) setError(message(e, keep("librarySharing.common.revokeFailed")));
    } finally {
      await loadGrants();
      if (current()) setBusy(null);
    }
  };

  const titleId = "library-share-title";
  const peerName = (peerId: string) =>
    fed?.peers.find((p) => p.peer_id === peerId)?.name ?? peerId.slice(0, 8);

  return createPortal(
    <div className={dlg.backdrop} onMouseDown={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`${dlg.dialog} ${dlg.pinned} ${styles.dialog}`}
        data-testid="library-share"
        data-kind={kind}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={dlg.head}>
          <h2 id={titleId} className={dlg.tag}>
            {t("librarySharing.share.title")}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className={`${dlg.close} ${styles.close}`}
            aria-label={t("librarySharing.common.close")}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <p className={`${dlg.from} ${styles.from}`}>
          <span className={dlg.fromLabel}>{kindLabel(kind).toUpperCase()}</span>
          <span className={dlg.fromTitle}>{title}</span>
        </p>

        <div className={`${dlg.sheetBody} ${styles.body}`} data-testid="library-share-body">
          {loadError && (
            <p className={dlg.error} role="alert">
              {said(t, loadError)}
            </p>
          )}
          {peers === null && !loadError && (
            <p className={dlg.muted} role="status">
              {t("librarySharing.share.loading")}
            </p>
          )}
          {none && (
            <div className={styles.none} data-testid="library-share-none">
              <p className={styles.noneHead}>{t("librarySharing.share.noneHead")}</p>
              <p className={styles.help}>{t("librarySharing.share.noneHelp")}</p>
              <Link className={styles.linkAction} to={settingsPath("peers")} onClick={onClose}>
                {t("librarySharing.common.openPeers")}
              </Link>
            </div>
          )}
          {peers !== null && peers.length > 0 && (
            <>
              <span className={`${dlg.label} ${styles.label} ${styles.first}`} id="library-share-who">
                {t("librarySharing.share.peer")}
              </span>
              <div className={styles.tiles} role="radiogroup" aria-labelledby="library-share-who">
                {peers.map((p) => {
                  const row = peerRowState(p, fed?.owner ?? false, now);
                  return (
                    <button
                      key={p.peer_id}
                      type="button"
                      role="radio"
                      aria-checked={chosen?.peer_id === p.peer_id}
                      className={styles.tile}
                      data-peer={p.peer_id}
                      onClick={() => {
                        setPicked(p.peer_id);
                        setDone(null);
                        setError(null);
                      }}
                    >
                      <span className={styles.tileBody}>
                        <span className={styles.tileName}>{p.name}</span>
                      </span>
                      <span className={styles.state}>
                        <Led tone={row.led} />
                        <span className={row.kind === "connected" ? styles.wordOk : undefined}>
                          {row.word}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              <span className={`${dlg.label} ${styles.label}`} id="library-share-access">
                {t("librarySharing.share.access")}
              </span>
              <div
                className={`${styles.tiles} ${own.two}`}
                role="radiogroup"
                aria-labelledby="library-share-access"
              >
                {(["use", "edit"] as const).map((tile) => (
                  <button
                    key={tile}
                    type="button"
                    role="radio"
                    aria-checked={level === tile}
                    className={styles.tile}
                    data-level={tile}
                    disabled={busy !== null || (tile === "edit" && !canEdit(kind))}
                    onClick={() => setLevel(tile)}
                  >
                    <span className={styles.tileBody}>
                      <span className={styles.tileName}>{ACCESS_TILES[tile].name}</span>
                      <span className={styles.tileDesc}>
                        {tile === "edit" && !canEdit(kind) ? editOff(kind) : ACCESS_TILES[tile].desc}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
              <p className={styles.help} data-testid="library-share-gets">
                <b>{t("librarySharing.share.gets", { name: chosen?.name ?? t("librarySharing.share.thePeer") })}</b>{" "}
                {whatTheyGet(
                  chosen?.name ?? t("librarySharing.share.thePeerStart"),
                  fed?.self.name ?? t("librarySharing.share.thisInstance"),
                )}
                {level === "edit" && ` ${editNote(chosen?.name ?? t("librarySharing.share.thePeerStart"))}`}
                {kind === "specialist" && ` ${specialistNote(chosen?.name ?? t("librarySharing.share.thePeerStart"))}`}
                {(kind === "template" || kind === "variable") &&
                  ` ${inputsNote(kind, chosen?.name ?? t("librarySharing.share.thePeer"))}`}
              </p>

              <span className={`${dlg.label} ${styles.label}`}>
                {items.length
                  ? t("librarySharing.share.alongCount", { count: items.length, n: String(items.length) })
                  : t("librarySharing.share.along")}
              </span>
              {preview === null && !refused && !loadError && (
                <p className={dlg.muted} role="status">
                  {t("librarySharing.share.checking")}
                </p>
              )}
              {items.length > 0 && (
                <ul className={own.items} data-testid="library-share-items">
                  {items.map((it) => {
                    // A template travels under a slug of its name, never its id; its closure
                    // holds no other template (#2128 P4b).
                    const root = it.kind === kind && (it.id === id || kind === "template");
                    return (
                      <li key={`${it.kind}:${it.id}`} className={own.item}>
                        <span className={own.itemMain}>
                          <span className={own.itemTitle}>
                            <span className={own.kindChip}>{kindLabel(it.kind)}</span>
                            {it.title}
                          </span>
                          <span className={own.itemLine}>
                            {root ? it.id : t("librarySharing.share.neededBy", { title })}
                          </span>
                        </span>
                        <span className={`${own.stamp} ${root ? own.stampLit : ""}`}>
                          {!root && <Lock size={11} aria-hidden />}
                          {root ? t("librarySharing.share.chosen") : t("librarySharing.share.included")}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
              {items.length > 1 && (
                <p className={styles.help}>{alongNote(kind, chosen?.name ?? t("librarySharing.share.thePeer"))}</p>
              )}

              <span className={`${dlg.label} ${styles.label}`}>{t("librarySharing.share.expires")}</span>
              <Seg
                options={LIBRARY_EXPIRIES.map((o) => ({ value: String(o.seconds), label: o.label }))}
                value={String(seconds)}
                onChange={(v) => setSeconds(v === "null" ? null : Number(v))}
                label={t("librarySharing.share.expires")}
                className={styles.expiry}
                testId="library-share-expiry"
              />
              <p className={styles.help}>
                {seconds === null
                  ? t("librarySharing.share.staysShared")
                  : t("librarySharing.share.ends", { date: shortDate(now + seconds) })}
              </p>
              {chosen && chosen.connected === false && (
                <p className={styles.help} data-testid="library-share-offline">
                  {t("librarySharing.share.offline", { name: chosen.name })}
                </p>
              )}
              {existing && chosen && (
                <p className={styles.help} data-testid="library-share-existing">
                  {t("librarySharing.share.existing", { name: chosen.name })}
                </p>
              )}
            </>
          )}

          {/* Always visible: what never leaves, and the limit of that promise. */}
          {!none && (
            <div className={styles.disclosure} data-testid="library-share-secrets">
              <b className={own.secretsHead}>
                <KeyRound size={14} aria-hidden />
                {SECRETS_HEADLINE}
              </b>{" "}
              {secretsBody(Math.max(items.length, 1))}
              <span>{SECRETS_LIMIT}</span>
            </div>
          )}
          {refused && (
            <p className={`${dlg.error} ${own.refusal}`} role="alert" data-testid="library-share-refused">
              <b>
                {refused.code === "refused" ? t("librarySharing.share.refusedHead") : t("librarySharing.share.cantShare")}
              </b>{" "}
              {said(t, refused.detail)}
              {refused.code === "refused" && ` ${t("librarySharing.share.refusedTail")}`}
            </p>
          )}
          {error && (
            <p className={dlg.error} role="alert" data-testid="library-share-error">
              {said(t, error)}
            </p>
          )}
          {done && (
            <p className={styles.done} role="status" data-testid="library-share-done">
              {said(t, done)}
            </p>
          )}

          {live.length > 0 && (
            <section className={styles.listSection} aria-labelledby="library-share-live">
              <h3 id="library-share-live" className={`${dlg.label} ${styles.label} ${styles.first}`}>
                {t("librarySharing.share.sharedWith", { n: String(live.length) })}
              </h3>
              <ul className={styles.grants}>
                {live.map((g) => (
                  <li key={g.grant_id} className={styles.grant} data-testid="library-share-grant">
                    <span className={styles.grantMain}>
                      <span className={styles.grantTitle}>{peerName(g.peer_id)}</span>
                      <span className={styles.tagBox}>{g.level}</span>
                      <span className={styles.grantMeta}>
                        {t("librarySharing.share.grantMeta", {
                          expiry:
                            g.expires_at == null
                              ? t("librarySharing.share.noExpiry")
                              : t("librarySharing.share.until", { date: shortDate(g.expires_at) }),
                          since: shortDate(g.created_at),
                        })}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={`${btn.danger} ${btn.compact} ${styles.revoke}`}
                      aria-label={t("librarySharing.share.revokeFor", { name: peerName(g.peer_id) })}
                      disabled={busy !== null}
                      onClick={() => void revoke(g)}
                    >
                      {busy === g.grant_id ? t("librarySharing.share.revoking") : t("librarySharing.common.revoke")}
                    </button>
                  </li>
                ))}
              </ul>
              <p className={styles.help}>
                {t("librarySharing.share.revokeHelp")}
              </p>
            </section>
          )}
        </div>

        <div className={`${dlg.actions} ${styles.actions}`}>
          <button type="button" className={dlg.cancel} onClick={onClose}>
            {t("librarySharing.common.cancel")}
          </button>
          <button
            type="button"
            className={dlg.go}
            disabled={!canShare}
            data-testid="library-share-go"
            onClick={() => void share()}
          >
            {busy === "share" ? t("librarySharing.share.sharing") : t("librarySharing.share.share")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
