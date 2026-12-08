import { Check, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, api } from "../../lib/api";
import { shortDate, shortTime } from "../../lib/federation";
import {
  kindLabel,
  type LibraryUpdate,
  type ReviewFile,
  type ReviewItem,
  type SharedItem,
} from "../../lib/librarySharing";
import dlg from "../HudDialog.module.css";
import { PeerBadge } from "../federation/PeerBadge";
import { useAnswerFence } from "../federation/useAnswerFence";
import { useFocusContainment } from "../pulse/useModalDrawer";
import styles from "../federation/SharePeer.module.css";
import own from "./librarySharing.module.css";
import { acceptRefusal, parseDiff, type DiffLine } from "./reviewText";

const LINE: Record<DiffLine["kind"], string> = {
  hunk: own.lHunk,
  add: own.lAdd,
  del: own.lDel,
  ctx: own.lCtx,
};

const counts = (f: ReviewFile) => {
  const lines = f.diff ? parseDiff(f.diff) : [];
  return {
    add: lines.filter((l) => l.kind === "add").length,
    del: lines.filter((l) => l.kind === "del").length,
  };
};

function message(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** **Review shared update** (#2128, board 3): the waiting update of ONE shared item, before
 *  anything an agent reads changes. Per item a diff against the current copy, the specialists
 *  pinning a revision it replaces (the receiver's own items, outside the share too), the
 *  per-share auto-apply opt-in, and Accept / Reject naming the update by its digest.
 *
 *  The server re-checks everything at accept (the update is still the one waiting, the share is
 *  live): a stale or revoked accept writes nothing and says so here. */
export function UpdateReview({
  item,
  owner,
  onClose,
  onSettled,
  returnFocusTo,
}: {
  item: SharedItem;
  /** Whether THIS process serves federation: only it can apply (the server's `not_owner`). */
  owner: boolean;
  onClose: () => void;
  /** After an accept or a reject (applied, turned down, or refused): the caller re-reads. */
  onSettled: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [update, setUpdate] = useState<LibraryUpdate | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [auto, setAuto] = useState(item.apply_mode === "auto");
  const [busy, setBusy] = useState<"accept" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settled, setSettled] = useState<string | null>(null);
  const ticket = useAnswerFence(`${item.peer_id}/${item.grant_id}`);

  const load = useCallback(() => {
    const now = ticket();
    return api.libraryUpdate(item.peer_id, item.grant_id).then(
      (u) => {
        if (!now()) return;
        setUpdate(u);
        const first = u.items.find((i) => i.change !== "unchanged" && i.files.length);
        setCurrent((prev) => prev ?? (first ? `${first.kind}:${first.local_id}:${first.files[0].path}` : null));
      },
      (e: unknown) => {
        if (now()) setLoadError(message(e, "Couldn’t read the waiting update."));
      },
    );
  }, [item.peer_id, item.grant_id, ticket]);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useFocusContainment({ active: true, panelRef: dialogRef });
  useEffect(() => () => returnFocusTo?.focus?.(), [returnFocusTo]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const accept = async () => {
    if (!update || busy || settled) return;
    const now = ticket();
    setBusy("accept");
    setError(null);
    try {
      await api.acceptLibraryUpdate(item.peer_id, item.grant_id, update.digest);
      const want = auto ? "auto" : "review";
      if (want !== item.apply_mode) {
        try {
          await api.setLibraryApplyMode(item.peer_id, item.grant_id, want);
        } catch (e) {
          if (now())
            setError(`The update was applied, but the update setting didn’t change: ${message(e, "try again in Settings → Peers")}.`);
        }
      }
      if (now()) setSettled("Accepted. Your agents read the new revision from now on.");
      onSettled();
    } catch (e) {
      if (now()) {
        setError(acceptRefusal(e));
        onSettled();
        // Re-staged against the copy as it is now: show what Accept would apply this time.
        if (e instanceof ApiError && (e.record as { code?: unknown } | undefined)?.code === "changed")
          void load();
      }
    } finally {
      if (now()) setBusy(null);
    }
  };

  const reject = async () => {
    if (!update || busy || settled) return;
    const now = ticket();
    setBusy("reject");
    setError(null);
    try {
      await api.rejectLibraryUpdate(item.peer_id, item.grant_id, update.digest);
      if (now()) setSettled(`Turned down. Your copy stays as it was; a newer update from ${item.peer_name} replaces this one.`);
      onSettled();
    } catch (e) {
      if (now()) {
        setError(`Nothing changed: ${message(e, "the update couldn’t be turned down")}`);
        onSettled();
      }
    } finally {
      if (now()) setBusy(null);
    }
  };

  const items = update?.items ?? [];
  const changed = items.filter((i) => i.change !== "unchanged");
  const first = !item.local_id;
  const files: { it: ReviewItem; f: ReviewFile; key: string }[] = changed.flatMap((it) =>
    it.files.map((f) => ({ it, f, key: `${it.kind}:${it.local_id}:${f.path}` })),
  );
  const shown = files.find((x) => x.key === current) ?? files[0];
  const titleId = "library-review-title";
  const offAccept = !owner || !update || busy !== null || settled !== null;

  return createPortal(
    <div className={dlg.backdrop} onMouseDown={() => !busy && onClose()}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy === "accept" || undefined}
        className={`${dlg.dialog} ${dlg.pinned} ${own.review}`}
        data-testid="library-review"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={dlg.head}>
          <h2 id={titleId} className={dlg.tag}>
            Review shared update
          </h2>
          <button
            ref={closeRef}
            type="button"
            className={`${dlg.close} ${styles.close}`}
            aria-label="Close"
            disabled={busy !== null}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <p className={`${dlg.from} ${styles.from}`}>
          <span className={dlg.fromLabel}>{kindLabel(item.kind).toUpperCase()}</span>
          <span className={dlg.fromTitle}>{item.title}</span>
          <PeerBadge name={item.peer_name} />
        </p>
        <div className={`${dlg.sheetBody} ${styles.body}`} data-testid="library-review-body">
          {loadError && (
            <p className={dlg.error} role="alert">
              {loadError}
            </p>
          )}
          {!update && !loadError && (
            <p className={dlg.muted} role="status">
              Reading the update…
            </p>
          )}
          {update && (
            <>
              <div className={own.metaRow}>
                <span>
                  Changes{" "}
                  <b>
                    {changed.length} of {items.length}
                  </b>{" "}
                  {items.length === 1 ? "item" : "items"}
                </span>
                <span>
                  Arrived{" "}
                  <b>
                    {shortDate(update.staged_at)} {shortTime(update.staged_at)}
                  </b>
                </span>
                <span className={own.verified}>
                  <ShieldCheck size={13} aria-hidden />
                  Bundle verified
                </span>
              </div>
              <p className={styles.help} data-testid="library-review-lead">
                {first
                  ? "Nothing is added to your library until you accept."
                  : "Your agents keep reading the current copy until you accept."}{" "}
                This is text they follow, so read it as you would a prompt.
              </p>
              <div className={own.revgrid}>
                <ul className={own.files} aria-label="Changed files">
                  {items.map((it) =>
                    it.change === "unchanged" ? (
                      <li key={`${it.kind}:${it.local_id}`} className={`${own.fileopt} ${own.same}`}>
                        <span className={own.fo1}>
                          <span className={own.kindChip}>{kindLabel(it.kind)}</span>
                          {it.title}
                        </span>
                        <span className={own.fo2}>no change</span>
                      </li>
                    ) : (
                      it.files.map((f) => {
                        const key = `${it.kind}:${it.local_id}:${f.path}`;
                        const c = counts(f);
                        return (
                          <li key={key}>
                            <button
                              type="button"
                              className={own.fileopt}
                              aria-current={shown?.key === key ? "true" : undefined}
                              data-testid="library-review-file"
                              onClick={() => setCurrent(key)}
                            >
                              <span className={own.fo1}>
                                <span className={own.kindChip}>{kindLabel(it.kind)}</span>
                                {it.title}
                                {it.change === "new" && <span className={styles.tagBox}>new</span>}
                              </span>
                              <span className={own.fo2}>
                                {f.path} · <span className={own.add}>+{c.add}</span>{" "}
                                <span className={own.del}>−{c.del}</span>
                              </span>
                            </button>
                          </li>
                        );
                      })
                    ),
                  )}
                </ul>
                {shown && (
                  <div className={own.diff} data-testid="library-review-diff">
                    <div className={own.diffHead}>
                      <b>
                        {shown.it.local_id} / {shown.f.path}
                      </b>
                      <span>{shown.f.change}</span>
                    </div>
                    {shown.f.binary ? (
                      <p className={styles.help}>A binary file: its content isn’t shown as text.</p>
                    ) : (
                      <pre className={own.diffBody}>
                        {parseDiff(shown.f.diff ?? "").map((l, i) => (
                          <span key={i} className={`${own.l} ${LINE[l.kind]}`} data-kind={l.kind}>
                            <span className={own.ln}>{l.n ?? ""}</span>
                            <span className={own.sg} aria-hidden="true">
                              {l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
                            </span>
                            <span className={own.tx}>
                              {l.kind === "add" && <span className={own.sr}>added: </span>}
                              {l.kind === "del" && <span className={own.sr}>removed: </span>}
                              {l.text}
                            </span>
                          </span>
                        ))}
                      </pre>
                    )}
                    {shown.f.cut && (
                      <p className={styles.help}>The diff is long; only its start is shown.</p>
                    )}
                  </div>
                )}
              </div>

              {update.pinned.length > 0 && (
                <section aria-labelledby="library-review-pinned" data-testid="library-review-pinned">
                  <h3 id="library-review-pinned" className={`${dlg.label} ${styles.label}`}>
                    Needs a re-save · {update.pinned.length}
                  </h3>
                  <p className={styles.help}>
                    These pin a revision this update replaces. After you accept, each one asks for
                    a re-save before it runs again, so nothing runs the new text under an old
                    approval.
                  </p>
                  <ul className={own.deps}>
                    {update.pinned.map((d) => (
                      <li key={`${d.kind}:${d.id}`} className={own.dep}>
                        <span className={own.itemMain}>
                          <span className={own.itemTitle}>
                            <span className={own.kindChip}>{kindLabel(d.kind === "specialist" ? "Specialist" : d.kind)}</span>
                            {d.title}
                            {d.version != null && ` · v${d.version}`}
                            {d.in_share === false && (
                              <span className={styles.tagBox}>your item · not in this share</span>
                            )}
                          </span>
                          {!!d.skills?.length && (
                            <span className={own.itemLine}>Pins {d.skills.join(", ")}</span>
                          )}
                        </span>
                        <span className={own.need}>Re-save</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <h3 className={`${dlg.label} ${styles.label}`}>Updates to this share</h3>
              <label className={`${styles.ack} ${own.check}`}>
                <input
                  type="checkbox"
                  checked={auto}
                  disabled={busy !== null || settled !== null || !owner}
                  data-testid="library-review-auto"
                  onChange={(e) => setAuto(e.target.checked)}
                />
                <span>
                  Apply {item.peer_name}’s updates automatically from now on
                  <span className={own.checkDesc}>
                    Only for {item.title}
                    {items.length > 1 ? ` and the ${items.length - 1} ${items.length === 2 ? "item" : "items"} that come with it` : ""}. An
                    update that changes something a specialist pins still waits here for you.
                    Change it any time in Settings → Peers.
                  </span>
                </span>
              </label>
            </>
          )}
          {busy === "accept" && (
            <div className={own.neutralBox} role="status" data-testid="library-review-applying">
              <span className={own.neutralHead}>
                Applying the update
              </span>
              Launches and plan approvals that use these items wait until it finishes. If it fails
              part-way, every item goes back to how it was and the update stays here to try again.
            </div>
          )}
          {!owner && (
            <p className={styles.help} data-testid="library-review-not-owner">
              Another BattleLab process serves federation for this instance: accept the update there.
            </p>
          )}
          {error && (
            <p className={dlg.error} role="alert" data-testid="library-review-error">
              {error}
            </p>
          )}
          {settled && (
            <p className={styles.done} role="status" data-testid="library-review-done">
              {settled}
            </p>
          )}
        </div>
        <div className={`${dlg.actions} ${styles.actions}`}>
          {settled ? (
            <button type="button" className={dlg.go} onClick={onClose}>
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                className={dlg.cancel}
                disabled={!update || busy !== null}
                data-testid="library-review-reject"
                onClick={() => void reject()}
              >
                {busy === "reject" ? "Turning down…" : "Reject"}
              </button>
              <button
                type="button"
                className={dlg.go}
                disabled={offAccept}
                data-testid="library-review-accept"
                onClick={() => void accept()}
              >
                {busy === "accept" ? (
                  "Applying…"
                ) : (
                  <>
                    <Check size={14} aria-hidden /> {first ? "Accept and add" : "Accept update"}
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
