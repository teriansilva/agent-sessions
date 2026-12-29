/** Public link… (#2527 P5): a link anyone can open without a BattleLab account, to read this
 *  room or, on a "Can write" link, to write in it under a name they choose. Also this room's live
 *  links, each with Revoke.
 *
 *  The link is shown ONCE (the server keeps only its digest), so the created state leads with it,
 *  and an outside press no longer closes the dialog then. Which bots a visitor can wake is the
 *  server's rule, spelled out here per bot: this instance's own bots set to answer everyone, and
 *  not one that skips approvals (a visitor's turn is unattended, which such a session refuses).
 *  A paired instance's bot never answers a visitor. The room's guardrails go with every bot turn
 *  a visitor starts; a room link has no guardrails or calls of its own. */
import { Copy, Globe, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  EXPIRY_PRESETS,
  expiryFor,
  formatWhen,
  nowSeconds,
  type CreatedShare,
  type ExpiryPreset,
  type ShareList,
  type ShareMode,
} from "../../lib/shareFormat";
import type { Room, RoomMember } from "../../types/rooms";
import { ArtifactDialog } from "../artifacts/ArtifactDialog";
import { ShareRow } from "../shares/ShareRow";
import shares from "../shares/Shares.module.css";
import { peerBots, visitorBots } from "./roomModel";
import styles from "../artifacts/artifacts.module.css";

// What a "Can write" link risks (`peerRooms.link.risk`) is accepted before it is made: the
// server refuses one without `accept_risk`.

/** A failure's words: the server's as they came, else our own. */
const message = (e: unknown, fallback: Said): Said =>
  e instanceof ApiError && e.message ? e.message : fallback;

const nicks = (list: RoomMember[]) => list.map((b) => `@${b.nickname}`).join(", ");

export function RoomLinkDialog({
  room,
  onClose,
  returnFocusTo,
}: {
  room: Room;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const brand = useBrand();
  const accessId = useId();
  const pwId = useId();
  const expiryId = useId();
  const historyId = useId();
  const urlId = useId();
  const urlRef = useRef<HTMLInputElement | null>(null);
  const [list, setList] = useState<ShareList | null>(null);
  const [listError, setListError] = useState<Said | null>(null);
  const [mode, setMode] = useState<ShareMode>("view");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [preset, setPreset] = useState<ExpiryPreset>("1d");
  const [picked, setPicked] = useState("");
  const [history, setHistory] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [created, setCreated] = useState<CreatedShare | null>(null);
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [now, setNow] = useState(nowSeconds);
  // The create's answer carries the link's only copy: the dialog stays until it lands.
  const creatingRef = useRef(false);
  const close = useCallback(() => {
    if (!creatingRef.current) onClose();
  }, [onClose]);

  const reload = useCallback(
    () =>
      api.roomShares(room.id).then(
        (r) => {
          setList(r);
          setListError(null);
          setNow(nowSeconds());
        },
        (e: unknown) => setListError(message(e, keep("peerRooms.link.listFailed"))),
      ),
    [room.id],
  );
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    if (created) urlRef.current?.focus({ preventScroll: true });
  }, [created]);

  const { wake, skips, onlyMe } = visitorBots(room);
  const theirs = peerBots(room);
  const earlier = Math.max(0, room.last_seq);
  const expiresAt = expiryFor(preset, now, picked);
  const badDate = typeof expiresAt === "number" && !Number.isFinite(expiresAt);
  const available = list?.available !== false;
  const live = list?.shares ?? [];

  const create = async () => {
    if (creatingRef.current || badDate || !available) return;
    if (mode === "send" && !accepted) return;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    try {
      const made = await api.createRoomShare({
        room_id: room.id,
        mode,
        ...(password ? { password } : {}),
        expires_at: expiryFor(preset, nowSeconds(), picked),
        history,
        ...(mode === "send" ? { accept_risk: true as const } : {}),
      });
      setCreated(made);
      setPassword("");
      setCopied(null);
      await reload();
    } catch (e) {
      setError(message(e, keep("sharing.createFailed")));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const revoke = async (shareId: string) => {
    setRevoking(shareId);
    setError(null);
    try {
      await api.revokeShare(shareId);
      if (created?.share.share_id === shareId) setCreated(null);
    } catch (e) {
      setError(message(e, keep("sharing.revokeOneFailed")));
    } finally {
      setRevoking(null);
      await reload();
    }
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.url);
      setCopied("ok");
    } catch {
      urlRef.current?.select();
      setCopied("failed");
    }
  };

  const wakeList = (
    <div className={styles.warn} data-testid="room-link-bots">
      <TriangleAlert size={16} aria-hidden="true" />
      <div>
        <p data-testid="room-link-wake">
          {wake.length > 0
            ? rich(t("peerRooms.link.wake", protect({ names: nicks(wake) })), [(s) => <b>{s}</b>])
            : rich(t("peerRooms.link.noWake"), [(s) => <b>{s}</b>])}
        </p>
        {skips.length > 0 && (
          <p className={styles.note} data-testid="room-link-skips">
            {t("peerRooms.link.skips", { count: skips.length, names: nicks(skips) })}
          </p>
        )}
        {onlyMe.length > 0 && (
          <p className={styles.note} data-testid="room-link-only-me">
            {t("peerRooms.link.onlyMe", { count: onlyMe.length, names: nicks(onlyMe) })}
          </p>
        )}
        {theirs.length > 0 && (
          <p className={styles.note}>
            {t("peerRooms.link.peerBots", { names: nicks(theirs) })}
          </p>
        )}
        <p className={styles.note} data-testid="room-link-guardrails">
          {room.guardrails
            ? t("peerRooms.link.guardrails")
            : t("peerRooms.link.noGuardrails")}
        </p>
      </div>
    </div>
  );

  return (
    <ArtifactDialog
      tag={t("peerRooms.common.roomTag")}
      value={room.title}
      title={created ? t("peerRooms.link.titleCreated") : t("peerRooms.link.title", { title: room.title })}
      onClose={close}
      returnFocusTo={returnFocusTo}
      testId="room-link-dialog"
      sticky={!!created || creating}
      wide
      actions={
        created ? (
          <button type="button" className={styles.primary} onClick={close}>
            {t("peerRooms.link.done")}
          </button>
        ) : (
          <>
            <button type="button" className={styles.ghost} disabled={creating} onClick={close}>
              {t("sharing.cancel")}
            </button>
            <button
              type="button"
              className={styles.primary}
              disabled={
                creating || badDate || !available || !list || (mode === "send" && !accepted)
              }
              onClick={() => void create()}
              data-testid="room-link-create"
            >
              <Globe size={14} aria-hidden="true" /> {creating ? t("sharing.creating") : t("sharing.public.create")}
            </button>
          </>
        )
      }
    >
      <div className={styles.repoForm}>
        {created ? (
          <section aria-label={t("sharing.public.newLink")} data-testid="room-link-created">
            <div className={shares.chips}>
              <span className={`${shares.chip} ${shares.chipMode}`}>
                {created.share.mode === "send" ? t("peerRooms.link.chipCanWrite") : t("sharing.chip.viewOnly")}
              </span>
              <span
                className={
                  created.share.has_password ? shares.chip : `${shares.chip} ${shares.chipWarn}`
                }
              >
                {created.share.has_password ? t("sharing.chip.password") : t("sharing.chip.noPassword")}
              </span>
              <span className={shares.chip}>
                {created.share.expires_at == null
                  ? t("sharing.chip.neverExpires")
                  : t("sharing.chip.ends", { when: formatWhen(created.share.expires_at).toUpperCase() })}
              </span>
            </div>
            <label className={styles.fieldLbl} htmlFor={urlId}>
              {t("sharing.public.linkLabel")}
            </label>
            <input
              ref={urlRef}
              id={urlId}
              className={`${styles.optInput} ${shares.url}`}
              readOnly
              value={created.url}
              data-testid="room-link-url"
              onFocus={(e) => e.currentTarget.select()}
            />
            <p className={styles.note}>
              {t("sharing.public.shownOnce")}
            </p>
            <div className={shares.linkActions}>
              <button type="button" className={styles.ghost} onClick={() => void copy()}>
                <Copy size={14} aria-hidden="true" /> {copied === "ok" ? t("sharing.copied") : t("sharing.copy")}
              </button>
            </div>
            {copied === "failed" && (
              <p className={styles.error} role="alert">
                {t("sharing.copyFailed")}
              </p>
            )}
          </section>
        ) : (
          <>
            {!available && (
              <p className={styles.error} role="note" data-testid="room-link-unavailable">
                {list?.reason ?? t("sharing.public.off", { product: brand.name })}
              </p>
            )}
            <span className={styles.optLbl} id={accessId}>
              {t("sharing.public.access")}
            </span>
            <div
              className={styles.presets}
              role="group"
              aria-labelledby={accessId}
              data-testid="room-link-mode"
            >
              <button
                type="button"
                className={styles.preset}
                aria-pressed={mode === "view"}
                onClick={() => setMode("view")}
              >
                {t("sharing.public.viewName")}
              </button>
              <button
                type="button"
                className={styles.preset}
                aria-pressed={mode === "send"}
                onClick={() => setMode("send")}
                data-testid="room-link-mode-send"
              >
                {t("peerRooms.link.canWrite")}
              </button>
            </div>
            <p className={styles.note}>
              {mode === "send"
                ? t("peerRooms.link.sendNote")
                : t("peerRooms.link.viewNote")}
            </p>
            <p className={styles.note}>{t("peerRooms.link.disclosure")}</p>
            {mode === "send" && wakeList}

            {earlier > 0 && (
              <>
                <span className={styles.optLbl} id={historyId}>
                  {t("peerRooms.common.earlierMessages")}
                </span>
                <div
                  className={styles.presets}
                  role="group"
                  aria-labelledby={historyId}
                  data-testid="room-link-history"
                >
                  <button
                    type="button"
                    className={styles.preset}
                    aria-pressed={!history}
                    onClick={() => setHistory(false)}
                  >
                    {t("peerRooms.common.fromNowOn")}
                  </button>
                  <button
                    type="button"
                    className={styles.preset}
                    aria-pressed={history}
                    onClick={() => setHistory(true)}
                    data-testid="room-link-history-all"
                  >
                    {t("peerRooms.common.shareEarlier", { count: earlier, n: String(earlier) })}
                  </button>
                </div>
                <p className={styles.note}>
                  {history
                    ? t("peerRooms.link.historyAll")
                    : t("peerRooms.link.historyNow")}
                </p>
              </>
            )}

            <label className={styles.fieldLbl} htmlFor={pwId}>
              {t("peerRooms.link.passwordOptional")}
            </label>
            <div className={styles.optRow}>
              <input
                id={pwId}
                className={styles.optInput}
                type={showPw ? "text" : "password"}
                autoComplete="new-password"
                value={password}
                maxLength={200}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                className={styles.ghost}
                aria-pressed={showPw}
                onClick={() => setShowPw((v) => !v)}
              >
                {showPw ? t("sharing.hide") : t("sharing.show")}
              </button>
            </div>

            <span className={styles.optLbl} id={expiryId}>
              {t("sharing.expires")}
            </span>
            <div className={styles.presets} role="group" aria-labelledby={expiryId}>
              {EXPIRY_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={preset === p.id}
                  className={styles.preset}
                  onClick={() => {
                    setPreset(p.id);
                    setNow(nowSeconds());
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
            {preset === "date" && (
              <input
                className={styles.optInput}
                type="datetime-local"
                aria-label={t("sharing.public.endsAt")}
                value={picked}
                onChange={(e) => setPicked(e.target.value)}
              />
            )}
            <p className={styles.note} data-testid="room-link-expiry">
              {expiresAt == null
                ? t("sharing.public.neverExpires")
                : badDate
                  ? t("sharing.public.pickDate")
                  : t("sharing.public.endsHint", { when: formatWhen(expiresAt) })}
            </p>

            {mode === "send" && (
              <label className={styles.check} data-testid="room-link-risk">
                <input
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                />
                <span>{rich(t("peerRooms.link.risk"), [(s) => <b>{s}</b>])}</span>
              </label>
            )}
          </>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}

        <section className={shares.listSection} aria-labelledby={`${accessId}-live`}>
          <h3 id={`${accessId}-live`} className={styles.optLbl}>
            {t("peerRooms.link.listHeading", { n: String(live.length) })}
          </h3>
          {listError && (
            <p className={styles.error} role="alert">
              {said(t, listError)}
            </p>
          )}
          {list && live.length === 0 && (
            <p className={styles.note}>{t("peerRooms.link.listEmpty")}</p>
          )}
          {live.length > 0 && (
            <ul className={shares.rows}>
              {live.map((s) => (
                <ShareRow
                  key={s.share_id}
                  share={s}
                  now={now}
                  busy={revoking === s.share_id}
                  onRevoke={() => void revoke(s.share_id)}
                  testId="room-link-row"
                  revokeTestId="room-link-revoke"
                />
              ))}
            </ul>
          )}
        </section>
      </div>
    </ArtifactDialog>
  );
}
