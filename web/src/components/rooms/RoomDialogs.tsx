/** Rooms (#2527 P1): the New room / Rename dialog, and the guardrails editor (#2605) for a room
 *  or one bot, on the artifacts dialog chrome (`ArtifactDialog`: modal, focus contained and
 *  returned, a bottom sheet at ≤800px). A refusal shows the server's own words and keeps the
 *  dialog open. */
import { useId, useState, type FormEvent } from "react";

import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { Room } from "../../types/rooms";
import { ArtifactDialog } from "../artifacts/ArtifactDialog";
import { GuardrailsField } from "../shares/GuardrailsField";
import { ROOM_GUARDRAILS_MAX } from "../../lib/roomGuardrails";
import styles from "../artifacts/artifacts.module.css";

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error ? e.message : keep("rooms.common.requestFailed");

export function RoomTitleDialog({
  room,
  onClose,
  onSaved,
  returnFocusTo,
}: {
  /** Rename this room; absent: create one. */
  room?: Room;
  onClose: () => void;
  onSaved: (room: Room) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const formId = useId();
  const [title, setTitle] = useState(room?.title ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const next = title.trim();
    if (busy || !next) return;
    setBusy(true);
    setError("");
    try {
      onSaved(room ? await api.patchRoom(room.id, { title: next }) : await api.createRoom(next));
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  };
  return (
    <ArtifactDialog
      tag={room ? t("rooms.titleDialog.renameTag") : t("rooms.titleDialog.newTag")}
      title={room ? t("rooms.titleDialog.renameTitle") : t("rooms.titleDialog.newTitle")}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="room-title-dialog"
      actions={
        <>
          <button type="button" className={styles.ghost} onClick={onClose}>
            {t("rooms.common.cancel")}
          </button>
          <button
            type="submit"
            form={formId}
            className={styles.primary}
            disabled={busy || !title.trim()}
          >
            {busy ? t("rooms.common.saving") : room ? t("rooms.common.rename") : t("rooms.titleDialog.create")}
          </button>
        </>
      }
    >
      <form id={formId} className={styles.repoForm} onSubmit={(e) => void submit(e)}>
        <label className={styles.fieldLbl}>
          {t("rooms.titleDialog.titleLabel")}
          <input
            className={styles.optInput}
            value={title}
            maxLength={120}
            autoComplete="off"
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("rooms.titleDialog.placeholder")}
          />
        </label>
        {!room && (
          <p className={styles.note}>{t("rooms.titleDialog.newNote")}</p>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
      </form>
    </ArtifactDialog>
  );
}

/** Edit the guardrails of a room or of one bot (#2605). Saving an empty field removes them. The
 *  next turn a bot takes carries what was saved; a turn already handed over keeps what it had. */
export function GuardrailsDialog({
  tag,
  value,
  title,
  initial,
  label,
  hint,
  placeholder,
  defaultText,
  note,
  testId,
  onSave,
  onClose,
  returnFocusTo,
}: {
  tag: string;
  value: string;
  title: string;
  initial: string;
  label: string;
  hint: string;
  placeholder: string;
  defaultText: string;
  /** One line above the field: who reads these. */
  note?: string;
  testId: string;
  onSave: (text: string) => Promise<void>;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const formId = useId();
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const changed = text.trim() !== initial.trim();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !changed) return;
    setBusy(true);
    setError("");
    try {
      await onSave(text.trim());
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  };
  return (
    <ArtifactDialog
      tag={tag}
      value={value}
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
      returnFocusTo={returnFocusTo}
      testId={testId}
      wide
      actions={
        <>
          <button type="button" className={styles.ghost} onClick={onClose} disabled={busy}>
            {t("rooms.common.cancel")}
          </button>
          <button
            type="submit"
            form={formId}
            className={styles.primary}
            disabled={busy || !changed}
            data-testid={`${testId}-save`}
          >
            {busy
              ? t("rooms.common.saving")
              : text.trim() || !initial.trim()
                ? t("rooms.guardrailsDialog.save")
                : t("rooms.guardrailsDialog.remove")}
          </button>
        </>
      }
    >
      <form id={formId} className={styles.repoForm} onSubmit={(e) => void submit(e)}>
        {note && <p className={styles.note}>{note}</p>}
        <GuardrailsField
          value={text}
          onChange={setText}
          audience=""
          label={label}
          hint={hint}
          placeholder={placeholder}
          defaultText={defaultText}
          max={ROOM_GUARDRAILS_MAX}
          disabled={busy}
          testId={`${testId}-field`}
        />
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
      </form>
    </ArtifactDialog>
  );
}
