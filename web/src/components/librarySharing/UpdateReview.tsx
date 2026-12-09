import { Check, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { engineName } from "../../app/engineRoster";
import { ApiError, api } from "../../lib/api";
import { shortDate, shortTime } from "../../lib/federation";
import {
  kindLabel,
  needsSettle,
  type LibraryUpdate,
  type ReviewFile,
  type ReviewItem,
  type SharedItem,
} from "../../lib/librarySharing";
import type { ShareChoice, SharePreviewItem } from "../../types/share";
import { SettleFields } from "../share/SettleFields";
import { NO_CHOICE } from "../share/shareRules";
import dlg from "../HudDialog.module.css";
import { PeerBadge } from "../federation/PeerBadge";
import { useAnswerFence } from "../federation/useAnswerFence";
import { useFocusContainment } from "../pulse/useModalDrawer";
import styles from "../federation/SharePeer.module.css";
import own from "./librarySharing.module.css";
import { DiffPane } from "./DiffPane";
import { acceptRefusal, diffCounts as counts } from "./reviewText";

function message(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

const codeOf = (e: unknown): unknown =>
  e instanceof ApiError ? (e.record as { code?: unknown } | undefined)?.code : undefined;

/** A shared specialist as the import's settle picker reads it (#1714 P2's `SettleFields`). */
function settleItem(it: ReviewItem): SharePreviewItem {
  return {
    key: `specialist:${it.owner_id}`,
    kind: "specialist",
    id: it.owner_id,
    title: it.title,
    dest: it.local_id,
    status: "new",
    reason: null,
    depends_on: [],
    uses: [],
    files: [],
    specialist: it.specialist ?? undefined,
  };
}

const sameChoice = (a: ShareChoice | null | undefined, b: ShareChoice | null | undefined) =>
  !!a && !!b && a.engine === b.engine && a.model === b.model && (a.effort ?? null) === (b.effort ?? null);

/** "Claude · claude-opus-5 · high": what a specialist runs on, in words. */
const choiceWords = (c: ShareChoice) =>
  [engineName(c.engine), c.model === "default" ? "agent default" : c.model, c.effort].filter(Boolean).join(" · ");

/** **Review shared update** (#2128, board 3): the waiting update of ONE shared item, before
 *  anything an agent reads changes. Per item a diff against the current copy, the specialists
 *  pinning a revision it replaces (the receiver's own items, outside the share too), the
 *  per-share auto-apply opt-in, and Accept / Reject naming the update by its digest.
 *
 *  A shared specialist (#2128 P4) says what it runs on HERE: the choice this instance made, kept
 *  across updates, or on a first copy the owner's suggestion when it works here. When neither
 *  works, the settle picker the file import uses asks for one, and Accept sends it.
 *
 *  A shared variable (#2128 P4b) says what its update does here: a secret arrives without its
 *  value, a change of what a secret accepts clears the value this instance set for it, and while
 *  a local template or project uses a variable whose rules change, Accept waits (the list names
 *  them). A variable whose kind changed can't be applied at all: the reason says so.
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
  // What a shared specialist runs on here, when the server asks the operator to choose.
  const [choice, setChoice] = useState<ShareChoice>(NO_CHOICE);
  const [settleProblem, setSettleProblem] = useState<string | undefined>(undefined);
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
      if (asking) await api.acceptLibraryUpdate(item.peer_id, item.grant_id, update.digest, choice);
      else await api.acceptLibraryUpdate(item.peer_id, item.grant_id, update.digest);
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
        if (codeOf(e) === "settle" && e instanceof ApiError && e.status === 422) {
          // The choice doesn't work here: said beside it, and nothing was written.
          setSettleProblem(message(e, "That choice doesn’t work here."));
          return;
        }
        setError(acceptRefusal(e));
        onSettled();
        // Re-staged against the copy as it is now, or what runs a specialist must be chosen
        // now: show what Accept would apply this time.
        // A use of a shared variable it changes, or a variable's kind changing (#2128 P4b):
        // read it again, so the reason and the list show what to do.
        const code = codeOf(e);
        if (code === "changed" || code === "settle" || code === "in_use" || code === "kind_changed") void load();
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
  const asking = needsSettle(update);
  const specialistsHere = items.filter((i) => i.specialist);
  // A mirrored specialist of this very share is re-pinned by the same apply: not a re-save.
  const pinned = (update?.pinned ?? []).filter((d) => d.in_share !== true);
  const variablesHere = items.filter(
    (i) => i.variable && ((i.change === "new" && i.variable.arrives_empty) || i.variable.contract_changed),
  );
  const inUse = update?.in_use ?? [];
  const offAccept =
    !owner ||
    !update ||
    busy !== null ||
    settled !== null ||
    (!!asking && !choice.engine) ||
    !!update.refused ||
    inUse.length > 0;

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
                  <DiffPane
                    testId="library-review-diff"
                    file={shown.f}
                    head={
                      <>
                        <b>
                          {shown.it.local_id} / {shown.f.path}
                        </b>
                        <span>{shown.f.change}</span>
                      </>
                    }
                  />
                )}
              </div>

              {specialistsHere.map((it) => {
                const view = it.specialist!;
                return (
                  <section
                    key={`runs:${it.local_id}`}
                    aria-label={`What ${it.title} runs on here`}
                    data-testid="library-review-runs"
                  >
                    <h3 className={`${dlg.label} ${styles.label}`}>Runs on here · {it.title}</h3>
                    {view.settled ? (
                      <p className={styles.help} data-testid="library-review-runs-line">
                        <b>{choiceWords(view.settled)}</b>{" "}
                        {sameChoice(view.kept, view.settled)
                          ? "· your choice, kept. The owner only suggests what runs it."
                          : "· the owner’s suggestion, which works here. Later updates keep it."}
                      </p>
                    ) : (
                      <SettleFields
                        item={settleItem(it)}
                        choice={choice}
                        disabled={busy !== null || settled !== null || !owner}
                        problem={settleProblem}
                        focusProblem
                        onChange={(next) => {
                          setChoice(next);
                          setSettleProblem(undefined);
                        }}
                      />
                    )}
                  </section>
                );
              })}

              {variablesHere.length > 0 && (
                <section aria-labelledby="library-review-variables" data-testid="library-review-variables">
                  <h3 id="library-review-variables" className={`${dlg.label} ${styles.label}`}>
                    Variables · {variablesHere.length}
                  </h3>
                  <ul className={own.deps}>
                    {variablesHere.map((it) => {
                      const v = it.variable!;
                      return (
                        <li key={`var:${it.local_id}`} className={own.dep}>
                          <span className={own.itemMain}>
                            <span className={own.itemTitle}>
                              <span className={own.kindChip}>{kindLabel(it.kind)}</span>
                              {it.title}
                            </span>
                            <span className={own.itemLine} data-testid="library-review-variable-note">
                              {v.clears_value
                                ? "What it accepts changes, so accepting clears the value you set for it. Set it again under Variables afterwards."
                                : v.contract_changed
                                  ? "What it accepts changes."
                                  : "Arrives without its value. Set your own under Variables; it never leaves this instance."}
                            </span>
                          </span>
                          {v.clears_value && <span className={own.need}>Value will be cleared</span>}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {inUse.length > 0 && (
                <section aria-labelledby="library-review-in-use" data-testid="library-review-in-use">
                  <h3 id="library-review-in-use" className={`${dlg.label} ${styles.label}`}>
                    Used here · {inUse.length}
                  </h3>
                  <p className={styles.help}>
                    This update changes what these shared variables accept, and they are in use here.
                    Accept waits until nothing here uses them: remove each use, or stop syncing.
                  </p>
                  <ul className={own.deps}>
                    {inUse.map((u) => (
                      <li key={`${u.kind}:${u.id}:${u.variable}`} className={own.dep}>
                        <span className={own.itemMain}>
                          <span className={own.itemTitle}>
                            <span className={own.kindChip}>{u.kind === "project" ? "Project" : kindLabel(u.kind)}</span>
                            {u.title}
                          </span>
                          <span className={own.itemLine}>Uses {u.variable}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {update.refused && (
                <p className={dlg.error} role="alert" data-testid="library-review-refused">
                  {update.refused}
                </p>
              )}

              {pinned.length > 0 && (
                <section aria-labelledby="library-review-pinned" data-testid="library-review-pinned">
                  <h3 id="library-review-pinned" className={`${dlg.label} ${styles.label}`}>
                    Needs a re-save · {pinned.length}
                  </h3>
                  <p className={styles.help}>
                    These pin a revision this update replaces. After you accept, each one asks for
                    a re-save before it runs again, so nothing runs the new text under an old
                    approval.
                  </p>
                  <ul className={own.deps}>
                    {pinned.map((d) => (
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
                    update that changes something a specialist pins, or clears a secret value you
                    set, still waits here for you.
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
