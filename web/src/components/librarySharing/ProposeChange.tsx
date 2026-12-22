import { Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  kindLabel,
  type EditableFiles,
  type SharedItem,
} from "../../lib/librarySharing";
import dlg from "../HudDialog.module.css";
import { PeerBadge } from "../federation/PeerBadge";
import { useAnswerFence } from "../federation/useAnswerFence";
import { useFocusContainment } from "../pulse/useModalDrawer";
import styles from "../federation/SharePeer.module.css";
import own from "./librarySharing.module.css";

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** **Propose a change** (#2128 P3): edit the files of a copy a peer shares with this instance at
 *  Edit, and send the change to its owner. The copy itself stays as it is: the owner reviews the
 *  change (or applies it automatically, if they chose to), and an accepted change comes back as
 *  an ordinary update.
 *
 *  Before anything is sent, the change is checked here for this instance's stored secrets and for
 *  keys, tokens and passwords; a match names the place, never the value, and nothing leaves. A
 *  binary file can't be edited here: it is kept as it is. */
export function ProposeChange({
  item,
  onClose,
  onSent,
  returnFocusTo,
}: {
  item: SharedItem;
  onClose: () => void;
  /** After a change was queued for the owner: the caller re-reads. */
  onSent: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [files, setFiles] = useState<EditableFiles | null>(null);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [current, setCurrent] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [sent, setSent] = useState<Said | null>(null);
  const ticket = useAnswerFence(`${item.peer_id}/${item.grant_id}`);

  useEffect(() => {
    const now = ticket();
    api.libraryEditable(item.peer_id, item.grant_id).then(
      (f) => {
        if (!now()) return;
        setFiles(f);
        const editable = f.files.filter((x) => x.text !== null);
        setTexts(
          Object.fromEntries(editable.map((x) => [x.path, x.text as string])),
        );
        setCurrent(editable[0]?.path ?? null);
      },
      (e: unknown) => {
        if (now()) setLoadError(message(e, keep("librarySharing.propose.loadFailed")));
      },
    );
  }, [item.peer_id, item.grant_id, ticket]);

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

  const original = Object.fromEntries(
    (files?.files ?? []).map((f) => [f.path, f.text]),
  );
  const changed = Object.entries(texts)
    .filter(([p, text]) => original[p] !== text)
    .map(([p]) => p);
  const owner = item.peer_name;

  const send = async () => {
    if (!files || busy || sent || changed.length === 0) return;
    const now = ticket();
    setBusy(true);
    setError(null);
    try {
      await api.proposeLibraryChange(
        item.peer_id,
        item.grant_id,
        texts,
        files.base_revision,
      );
      if (now())
        setSent(keep("librarySharing.propose.sent", { owner }));
      onSent();
    } catch (e) {
      if (now())
        setError(
          e instanceof ApiError && e.status === 503
            ? keep("librarySharing.propose.notSentEnd", {
                reason: e.message || keep("librarySharing.propose.checkCantRun"),
              })
            : keep("librarySharing.propose.notSent", {
                reason: message(e, keep("librarySharing.propose.notQueued")),
              }),
        );
    } finally {
      if (now()) setBusy(false);
    }
  };

  const titleId = "library-propose-title";
  const editable = (files?.files ?? []).filter((f) => f.text !== null);
  const binary = (files?.files ?? []).filter((f) => f.text === null);

  return createPortal(
    <div className={dlg.backdrop} onMouseDown={() => !busy && onClose()}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`${dlg.dialog} ${dlg.pinned} ${own.review}`}
        data-testid="library-propose"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={dlg.head}>
          <h2 id={titleId} className={dlg.tag}>
            {t("librarySharing.propose.title")}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className={`${dlg.close} ${styles.close}`}
            aria-label={t("librarySharing.common.close")}
            disabled={busy}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <p className={`${dlg.from} ${styles.from}`}>
          <span className={dlg.fromLabel}>
            {kindLabel(item.kind).toUpperCase()}
          </span>
          <span className={dlg.fromTitle}>
            {item.title || item.owner_item_id}
          </span>
          <span className={own.sharedBy}>{t("librarySharing.common.sharedBy")}</span>
          <PeerBadge name={owner} />
          <span className={own.useTag}>{t("librarySharing.common.edit")}</span>
        </p>
        <div className={`${dlg.sheetBody} ${styles.body}`}>
          {loadError && (
            <p className={dlg.error} role="alert">
              {said(t, loadError)}
            </p>
          )}
          {!files && !loadError && (
            <p className={dlg.muted} role="status">
              {t("librarySharing.propose.reading")}
            </p>
          )}
          {files && (
            <>
              <p className={styles.help} data-testid="library-propose-lead">
                {t("librarySharing.propose.lead", { owner, noun: kindLabel(item.kind).toLowerCase() })}
              </p>
              <div className={own.editor}>
                <ul className={own.files} aria-label={t("librarySharing.propose.files")}>
                  {editable.map((f) => (
                    <li key={f.path}>
                      <button
                        type="button"
                        className={own.fileopt}
                        aria-current={current === f.path ? "true" : undefined}
                        data-testid="library-propose-file"
                        onClick={() => setCurrent(f.path)}
                      >
                        <span className={own.fo1}>{f.path}</span>
                        <span className={own.fo2}>
                          {changed.includes(f.path) ? t("librarySharing.propose.edited") : t("librarySharing.propose.unchanged")}
                        </span>
                      </button>
                    </li>
                  ))}
                  {binary.map((f) => (
                    <li key={f.path} className={`${own.fileopt} ${own.same}`}>
                      <span className={own.fo1}>{f.path}</span>
                      <span className={own.fo2}>{t("librarySharing.propose.binary")}</span>
                    </li>
                  ))}
                </ul>
                {current !== null && (
                  <label className={own.editorField}>
                    <span className={`${dlg.label} ${styles.label}`}>
                      {current}
                    </span>
                    <textarea
                      className={own.editorText}
                      value={texts[current] ?? ""}
                      spellCheck={false}
                      disabled={busy || sent !== null}
                      data-testid="library-propose-text"
                      onChange={(e) => {
                        const value = e.target.value;
                        setTexts((prev) => ({ ...prev, [current]: value }));
                      }}
                    />
                  </label>
                )}
              </div>
            </>
          )}
          {error && (
            <p
              className={dlg.error}
              role="alert"
              data-testid="library-propose-error"
            >
              {said(t, error)}
            </p>
          )}
          {sent && (
            <p
              className={styles.done}
              role="status"
              data-testid="library-propose-done"
            >
              {said(t, sent)}
            </p>
          )}
        </div>
        <div className={`${dlg.actions} ${styles.actions}`}>
          {sent ? (
            <button type="button" className={dlg.go} onClick={onClose}>
              {t("librarySharing.common.done")}
            </button>
          ) : (
            <>
              <button
                type="button"
                className={dlg.cancel}
                disabled={busy}
                onClick={onClose}
              >
                {t("librarySharing.common.cancel")}
              </button>
              <button
                type="button"
                className={dlg.go}
                disabled={!files || busy || changed.length === 0}
                data-testid="library-propose-send"
                onClick={() => void send()}
              >
                {busy ? (
                  t("librarySharing.propose.sending")
                ) : (
                  <>
                    <Send size={14} aria-hidden /> {t("librarySharing.propose.sendTo", { owner })}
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
