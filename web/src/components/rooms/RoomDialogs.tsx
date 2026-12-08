/** Rooms (#2527 P1): the New room / Rename dialog, on the artifacts dialog chrome
 *  (`ArtifactDialog`: modal, focus contained and returned, a bottom sheet at ≤800px). A refusal
 *  shows the server's own words and keeps the dialog open. */
import { useId, useState, type FormEvent } from "react";

import { ApiError, api } from "../../lib/api";
import type { Room } from "../../types/rooms";
import { ArtifactDialog } from "../artifacts/ArtifactDialog";
import styles from "../artifacts/artifacts.module.css";

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error ? e.message : "The request failed. Try again.";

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
  const formId = useId();
  const [title, setTitle] = useState(room?.title ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
      tag={room ? "Rename room" : "New room"}
      title={room ? "Give this room another title" : "A conversation that starts with only you in it"}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="room-title-dialog"
      actions={
        <>
          <button type="button" className={styles.ghost} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            className={styles.primary}
            disabled={busy || !title.trim()}
          >
            {busy ? "Saving…" : room ? "Rename" : "Create room"}
          </button>
        </>
      }
    >
      <form id={formId} className={styles.repoForm} onSubmit={(e) => void submit(e)}>
        <label className={styles.fieldLbl}>
          Title
          <input
            className={styles.optInput}
            value={title}
            maxLength={120}
            autoComplete="off"
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Checkout redesign"
          />
        </label>
        {!room && (
          <p className={styles.note}>
            You add bots afterwards. Each bot is its own session with a nickname; it answers when
            you address it.
          </p>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </form>
    </ArtifactDialog>
  );
}
