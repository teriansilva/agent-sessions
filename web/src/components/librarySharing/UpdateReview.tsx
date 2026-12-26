import { Check, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBrand } from "../../app/brand";
import { engineName } from "../../app/engineRoster";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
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
import { acceptRefusalSaid, diffCounts as counts } from "./reviewText";

function message(e: unknown, fallback: Said): Said {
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
const choiceWords = (t: (id: string) => string, c: ShareChoice) =>
  [engineName(c.engine), c.model === "default" ? t("librarySharing.review.agentDefault") : c.model, c.effort]
    .filter(Boolean)
    .join(" · ");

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
  const t = useT();
  const brand = useBrand();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [update, setUpdate] = useState<LibraryUpdate | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [auto, setAuto] = useState(item.apply_mode === "auto");
  const [busy, setBusy] = useState<"accept" | "reject" | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [settled, setSettled] = useState<Said | null>(null);
  // What a shared specialist runs on here, when the server asks the operator to choose.
  const [choice, setChoice] = useState<ShareChoice>(NO_CHOICE);
  const [settleProblem, setSettleProblem] = useState<Said | undefined>(undefined);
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
        if (now()) setLoadError(message(e, keep("librarySharing.review.loadFailed")));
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
            setError(
              keep("librarySharing.review.modeNotChanged", {
                reason: message(e, keep("librarySharing.review.modeNotChangedReason")),
              }),
            );
        }
      }
      if (now()) setSettled(keep("librarySharing.review.accepted"));
      onSettled();
    } catch (e) {
      if (now()) {
        if (codeOf(e) === "settle" && e instanceof ApiError && e.status === 422) {
          // The choice doesn't work here: said beside it, and nothing was written.
          setSettleProblem(message(e, keep("librarySharing.review.settleProblem")));
          return;
        }
        setError(acceptRefusalSaid(e, brand.name));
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
      if (now()) setSettled(keep("librarySharing.review.turnedDown", { peer: item.peer_name }));
      onSettled();
    } catch (e) {
      if (now()) {
        setError(
          keep("librarySharing.review.nothingChanged", {
            reason: message(e, keep("librarySharing.review.notTurnedDown")),
          }),
        );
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
            {t("librarySharing.review.title")}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className={`${dlg.close} ${styles.close}`}
            aria-label={t("librarySharing.common.close")}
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
              {said(t, loadError)}
            </p>
          )}
          {!update && !loadError && (
            <p className={dlg.muted} role="status">
              {t("librarySharing.review.reading")}
            </p>
          )}
          {update && (
            <>
              <div className={own.metaRow}>
                <span>
                  {rich(
                    t(
                      "librarySharing.review.changes",
                      protect({ count: items.length, changed: String(changed.length), total: String(items.length) }),
                    ),
                    [(s) => <b>{s}</b>],
                  )}
                </span>
                <span>
                  {rich(
                    t(
                      "librarySharing.review.arrived",
                      protect({ date: shortDate(update.staged_at), time: shortTime(update.staged_at) }),
                    ),
                    [(s) => <b>{s}</b>],
                  )}
                </span>
                <span className={own.verified}>
                  <ShieldCheck size={13} aria-hidden />
                  {t("librarySharing.review.verified")}
                </span>
              </div>
              <p className={styles.help} data-testid="library-review-lead">
                {first ? t("librarySharing.review.leadFirst") : t("librarySharing.review.lead")}
              </p>
              <div className={own.revgrid}>
                <ul className={own.files} aria-label={t("librarySharing.common.changedFiles")}>
                  {items.map((it) =>
                    it.change === "unchanged" ? (
                      <li key={`${it.kind}:${it.local_id}`} className={`${own.fileopt} ${own.same}`}>
                        <span className={own.fo1}>
                          <span className={own.kindChip}>{kindLabel(it.kind)}</span>
                          {it.title}
                        </span>
                        <span className={own.fo2}>{t("librarySharing.review.noChange")}</span>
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
                                {it.change === "new" && <span className={styles.tagBox}>{t("librarySharing.review.new")}</span>}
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
                    aria-label={t("librarySharing.review.runsLabel", { title: it.title })}
                    data-testid="library-review-runs"
                  >
                    <h3 className={`${dlg.label} ${styles.label}`}>
                      {t("librarySharing.review.runsHead", { title: it.title })}
                    </h3>
                    {view.settled ? (
                      <p className={styles.help} data-testid="library-review-runs-line">
                        {rich(
                          sameChoice(view.kept, view.settled)
                            ? t("librarySharing.review.runsKept", protect({ choice: choiceWords(t, view.settled) }))
                            : t("librarySharing.review.runsSuggested", protect({ choice: choiceWords(t, view.settled) })),
                          [(s) => <b>{s}</b>],
                        )}
                      </p>
                    ) : (
                      <SettleFields
                        item={settleItem(it)}
                        choice={choice}
                        disabled={busy !== null || settled !== null || !owner}
                        problem={settleProblem === undefined ? undefined : said(t, settleProblem)}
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
                    {t("librarySharing.review.variables", { n: String(variablesHere.length) })}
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
                                ? t("librarySharing.review.varClears")
                                : v.contract_changed
                                  ? t("librarySharing.review.varChanged")
                                  : t("librarySharing.review.varEmpty")}
                            </span>
                          </span>
                          {v.clears_value && <span className={own.need}>{t("librarySharing.review.varWillClear")}</span>}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {inUse.length > 0 && (
                <section aria-labelledby="library-review-in-use" data-testid="library-review-in-use">
                  <h3 id="library-review-in-use" className={`${dlg.label} ${styles.label}`}>
                    {t("librarySharing.review.inUseHead", { n: String(inUse.length) })}
                  </h3>
                  <p className={styles.help}>{t("librarySharing.review.inUseHelp")}</p>
                  <ul className={own.deps}>
                    {inUse.map((u) => (
                      <li key={`${u.kind}:${u.id}:${u.variable}`} className={own.dep}>
                        <span className={own.itemMain}>
                          <span className={own.itemTitle}>
                            <span className={own.kindChip}>{u.kind === "project" ? t("librarySharing.review.project") : kindLabel(u.kind)}</span>
                            {u.title}
                          </span>
                          <span className={own.itemLine}>{t("librarySharing.review.uses", { variable: u.variable })}</span>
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
                    {t("librarySharing.review.pinnedHead", { n: String(pinned.length) })}
                  </h3>
                  <p className={styles.help}>{t("librarySharing.review.pinnedHelp")}</p>
                  <ul className={own.deps}>
                    {pinned.map((d) => (
                      <li key={`${d.kind}:${d.id}`} className={own.dep}>
                        <span className={own.itemMain}>
                          <span className={own.itemTitle}>
                            <span className={own.kindChip}>{kindLabel(d.kind)}</span>
                            {d.title}
                            {d.version != null && ` · v${d.version}`}
                            {d.in_share === false && (
                              <span className={styles.tagBox}>{t("librarySharing.review.notInShare")}</span>
                            )}
                          </span>
                          {!!d.skills?.length && (
                            <span className={own.itemLine}>
                              {t("librarySharing.review.pins", { skills: d.skills.join(", ") })}
                            </span>
                          )}
                        </span>
                        <span className={own.need}>{t("librarySharing.review.resave")}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <h3 className={`${dlg.label} ${styles.label}`}>{t("librarySharing.review.autoHead")}</h3>
              <label className={`${styles.ack} ${own.check}`}>
                <input
                  type="checkbox"
                  checked={auto}
                  disabled={busy !== null || settled !== null || !owner}
                  data-testid="library-review-auto"
                  onChange={(e) => setAuto(e.target.checked)}
                />
                <span>
                  {t("librarySharing.review.autoLabel", { peer: item.peer_name })}
                  <span className={own.checkDesc}>
                    {items.length > 1
                      ? t("librarySharing.review.autoOnlyWith", {
                          title: item.title,
                          count: items.length - 1,
                          n: String(items.length - 1),
                        })
                      : t("librarySharing.review.autoOnly", { title: item.title })}
                  </span>
                </span>
              </label>
            </>
          )}
          {busy === "accept" && (
            <div className={own.neutralBox} role="status" data-testid="library-review-applying">
              <span className={own.neutralHead}>{t("librarySharing.review.applyingHead")}</span>
              {t("librarySharing.review.applyingBody")}
            </div>
          )}
          {!owner && (
            <p className={styles.help} data-testid="library-review-not-owner">
              {t("librarySharing.review.notOwner", { product: brand.name })}
            </p>
          )}
          {error && (
            <p className={dlg.error} role="alert" data-testid="library-review-error">
              {said(t, error)}
            </p>
          )}
          {settled && (
            <p className={styles.done} role="status" data-testid="library-review-done">
              {said(t, settled)}
            </p>
          )}
        </div>
        <div className={`${dlg.actions} ${styles.actions}`}>
          {settled ? (
            <button type="button" className={dlg.go} onClick={onClose}>
              {t("librarySharing.common.done")}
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
                {busy === "reject" ? t("librarySharing.common.turningDown") : t("librarySharing.common.reject")}
              </button>
              <button
                type="button"
                className={dlg.go}
                disabled={offAccept}
                data-testid="library-review-accept"
                onClick={() => void accept()}
              >
                {busy === "accept" ? (
                  t("librarySharing.common.applying")
                ) : (
                  <>
                    <Check size={14} aria-hidden />{" "}
                    {first ? t("librarySharing.review.acceptAdd") : t("librarySharing.review.acceptUpdate")}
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
