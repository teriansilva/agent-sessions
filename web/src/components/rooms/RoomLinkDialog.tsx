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

import { ApiError, api } from "../../lib/api";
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

/** What a "Can write" link risks, accepted before it is made (the server refuses one without
 *  `accept_risk`). */
export const ROOM_SEND_RISK =
  "Anyone with this link can write in this room under any name, and wake the bots listed above." +
  " They run in your project folders and ask you before every tool.";

export const ROOM_DISCLOSURE =
  "Visitors read the room's messages and who is in it. Saved secret values are hidden; anything" +
  " else written in the room is visible. Files show by name only.";

const message = (e: unknown, fallback: string) =>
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
  const accessId = useId();
  const pwId = useId();
  const expiryId = useId();
  const historyId = useId();
  const urlId = useId();
  const urlRef = useRef<HTMLInputElement | null>(null);
  const [list, setList] = useState<ShareList | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [mode, setMode] = useState<ShareMode>("view");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [preset, setPreset] = useState<ExpiryPreset>("1d");
  const [picked, setPicked] = useState("");
  const [history, setHistory] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
        (e: unknown) => setListError(message(e, "Couldn’t load this room’s links.")),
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
      setError(message(e, "Couldn’t create the link."));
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
      setError(message(e, "Couldn’t revoke that link."));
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
          {wake.length > 0 ? (
            <>
              <b>Visitors can wake {nicks(wake)}</b> by writing @ and its nickname. Each asks you
              before every tool.
            </>
          ) : (
            <>
              <b>No bot here answers visitors,</b> so they can only talk with people in the room.
            </>
          )}
        </p>
        {skips.length > 0 && (
          <p className={styles.note} data-testid="room-link-skips">
            {nicks(skips)} {skips.length === 1 ? "skips" : "skip"} approvals, so{" "}
            {skips.length === 1 ? "it never takes" : "they never take"} a visitor’s turn.
          </p>
        )}
        {onlyMe.length > 0 && (
          <p className={styles.note} data-testid="room-link-only-me">
            {nicks(onlyMe)} {onlyMe.length === 1 ? "answers" : "answer"} only you.
          </p>
        )}
        {theirs.length > 0 && (
          <p className={styles.note}>
            Bots from paired instances ({nicks(theirs)}) never answer visitors.
          </p>
        )}
        <p className={styles.note} data-testid="room-link-guardrails">
          {room.guardrails
            ? "The room’s guardrails go with every turn a visitor starts."
            : "The room has no guardrails. Set them in the side panel to steer every bot turn, a visitor’s too."}
        </p>
      </div>
    </div>
  );

  return (
    <ArtifactDialog
      tag="Room"
      value={room.title}
      title={created ? "Your public link" : `A public link to “${room.title}”`}
      onClose={close}
      returnFocusTo={returnFocusTo}
      testId="room-link-dialog"
      sticky={!!created || creating}
      wide
      actions={
        created ? (
          <button type="button" className={styles.primary} onClick={close}>
            Done
          </button>
        ) : (
          <>
            <button type="button" className={styles.ghost} disabled={creating} onClick={close}>
              Cancel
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
              <Globe size={14} aria-hidden="true" /> {creating ? "Creating…" : "Create public link"}
            </button>
          </>
        )
      }
    >
      <div className={styles.repoForm}>
        {created ? (
          <section aria-label="New public link" data-testid="room-link-created">
            <div className={shares.chips}>
              <span className={`${shares.chip} ${shares.chipMode}`}>
                {created.share.mode === "send" ? "CAN WRITE" : "VIEW ONLY"}
              </span>
              <span
                className={
                  created.share.has_password ? shares.chip : `${shares.chip} ${shares.chipWarn}`
                }
              >
                {created.share.has_password ? "PASSWORD" : "NO PASSWORD"}
              </span>
              <span className={shares.chip}>
                {created.share.expires_at == null
                  ? "NEVER EXPIRES"
                  : `ENDS ${formatWhen(created.share.expires_at).toUpperCase()}`}
              </span>
            </div>
            <label className={styles.fieldLbl} htmlFor={urlId}>
              Public link — shown once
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
              Only a fingerprint of the link is stored. Copy it now; to share again, create a new
              link.
            </p>
            <div className={shares.linkActions}>
              <button type="button" className={styles.ghost} onClick={() => void copy()}>
                <Copy size={14} aria-hidden="true" /> {copied === "ok" ? "Copied" : "Copy"}
              </button>
            </div>
            {copied === "failed" && (
              <p className={styles.error} role="alert">
                Couldn’t copy here — the link is selected, copy it from the field.
              </p>
            )}
          </section>
        ) : (
          <>
            {!available && (
              <p className={styles.error} role="note" data-testid="room-link-unavailable">
                {list?.reason ?? "Public links are off on this BattleLab."}
              </p>
            )}
            <span className={styles.optLbl} id={accessId}>
              Access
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
                View only
              </button>
              <button
                type="button"
                className={styles.preset}
                aria-pressed={mode === "send"}
                onClick={() => setMode("send")}
                data-testid="room-link-mode-send"
              >
                Can write
              </button>
            </div>
            <p className={styles.note}>
              {mode === "send"
                ? "Visitors read the room and write in it under a name they give. Anyone can type any name."
                : "Visitors read the room as it goes on. They can’t write in it."}
            </p>
            <p className={styles.note}>{ROOM_DISCLOSURE}</p>
            {mode === "send" && wakeList}

            {earlier > 0 && (
              <>
                <span className={styles.optLbl} id={historyId}>
                  Earlier messages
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
                    From now on
                  </button>
                  <button
                    type="button"
                    className={styles.preset}
                    aria-pressed={history}
                    onClick={() => setHistory(true)}
                    data-testid="room-link-history-all"
                  >
                    {earlier === 1 ? "Share the earlier one" : `Share all ${earlier}`}
                  </button>
                </div>
                <p className={styles.note}>
                  {history
                    ? "Visitors read the room from its first message."
                    : "Visitors read the room from the moment the link is made."}
                </p>
              </>
            )}

            <label className={styles.fieldLbl} htmlFor={pwId}>
              Password (optional)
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
                {showPw ? "Hide" : "Show"}
              </button>
            </div>

            <span className={styles.optLbl} id={expiryId}>
              Expires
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
                aria-label="Link ends at"
                value={picked}
                onChange={(e) => setPicked(e.target.value)}
              />
            )}
            <p className={styles.note} data-testid="room-link-expiry">
              {expiresAt == null
                ? "Never expires. You can revoke it at any time."
                : badDate
                  ? "Pick the date and time the link should stop working."
                  : `Ends ${formatWhen(expiresAt)}. You can revoke it before then.`}
            </p>

            {mode === "send" && (
              <label className={styles.check} data-testid="room-link-risk">
                <input
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                />
                <span>
                  <b>Risky.</b> {ROOM_SEND_RISK}
                </span>
              </label>
            )}
          </>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}

        <section className={shares.listSection} aria-labelledby={`${accessId}-live`}>
          <h3 id={`${accessId}-live`} className={styles.optLbl}>
            Public links to this room · {live.length}
          </h3>
          {listError && (
            <p className={styles.error} role="alert">
              {listError}
            </p>
          )}
          {list && live.length === 0 && (
            <p className={styles.note}>No active links to this room.</p>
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
