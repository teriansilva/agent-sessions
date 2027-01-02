/** The room's message box (#2547): who the message goes to, and the API chat's own compose
 *  box and options (its classes too, so they look and fold alike). Files (picker and paste), a saved template (Insert), the sent-messages list
 *  (restore a recent message) and hold-to-talk are the API chat's pieces, reused, so the two
 *  boxes cannot drift apart.
 *
 *  A pasted file, a template and dictated speech carry no typed `@`: the To row is what
 *  addresses them. Nothing here is sent twice: one press is one request, and a send pressed
 *  while dictation still owes the box words waits for them. */
import { BookMarked, History, Mic, Paperclip, Send, Zap } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
} from "react";

import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { filesFromData, imageFilesFromAsyncClipboard } from "../../lib/clipboardImages";
import {
  appendSent,
  confirmSent,
  readSent,
  SENT_HISTORY_EVENT,
  type SentMessage,
} from "../../lib/sentHistory";
import { substituteFields, uploadStoredName } from "../../lib/templateMessage";
import type { Template } from "../../types/api";
import type { RoomFile, RoomMember, RoomPosted } from "../../types/rooms";
import { TemplatePickerModal } from "../templates/TemplatePickerModal";
import compose from "../terminal/Compose.module.css";
import { KeyBar, type KeyAction } from "../terminal/KeyBar";
import { SentMessagesModal } from "../terminal/SentMessagesModal";
import { useDictation } from "../terminal/useDictation";
import page from "../artifacts/artifacts.module.css";
import pane from "../structured/StructuredPane.module.css";
import { dropMention, fileName, mentionAt, recipients, sendLabel, suggest } from "./roomModel";
import { useAutoGrow } from "./useAutoGrow";
import styles from "./rooms.module.css";

/** The server's cap (`native_attachments.MAX_ATTACHMENTS`), checked here to say so early. */
export const MAX_FILES = 4;

const problem = (e: unknown, fallback: Said): Said =>
  e instanceof ApiError || e instanceof Error ? e.message : fallback;

export function RoomComposer({
  roomId,
  canAddress,
  onPosted,
  onFail,
  onRefused,
  sendNow,
  onSendNow,
}: {
  roomId: string;
  /** The bots a message can address now. */
  canAddress: readonly RoomMember[];
  /** The message is stored: show it. */
  onPosted: (out: RoomPosted) => void;
  onFail: (e: unknown) => void;
  /** The room no longer matches what this box showed (a picked bot left): read it again. */
  onRefused: () => void;
  /** Always send now, the room's own setting: it holds for everyone who writes here. */
  sendNow: boolean;
  onSendNow: (on: boolean) => void;
}) {
  const t = useT();
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  /** The bots the next message goes to (member ids): picked in the To row, or named in the last
   *  message. A follow-up without the `@name` used to reach nobody. */
  const [picked, setPicked] = useState<string[]>([]);
  const [files, setFiles] = useState<RoomFile[]>([]);
  const [uploading, setUploading] = useState(0);
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<Said>("");
  const [history, setHistory] = useState<SentMessage[]>(() => readSent());
  const [historyOpen, setHistoryOpen] = useState<HTMLElement | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState<HTMLElement | null>(null);

  const boxRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useAutoGrow(boxRef, text);
  /** The draft as it is NOW, for a send that finishes after more was typed. */
  const draft = useRef("");
  /** Slots taken by files held and files on their way, counted before any await so two pastes
   *  racing each other never exceed the cap. */
  const slots = useRef({ held: 0, inFlight: 0 });
  const alive = useRef(true);
  useEffect(() => {
    draft.current = text;
  }, [text]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    const refresh = () => setHistory(readSent());
    window.addEventListener(SENT_HISTORY_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(SENT_HISTORY_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const say = useCallback((message: Said) => {
    setNote(message);
    if (message) window.setTimeout(() => alive.current && setNote(""), 5000);
  }, []);

  // Hold to talk: the one recognizer the other composers use, writing into this box.
  const dict = useDictation(
    // Dictation's notices are kept messages (#2614), like this composer's own.
    { readDraft: () => text, writeDraft: setText, note: say, globalSpace: false },
    true,
  );
  const {
    listening: dictListening,
    finalizing: dictFinalizing,
    supported: dictSupported,
    micBtnRef,
    micHandlers,
  } = dict;
  const dictating = dictListening || dictFinalizing;
  const sendAfterDictation = useRef(false);

  const at = mentionAt(text, caret);
  const offered = suggest(canAddress, at ? at.query : null);
  /** Who this message goes to: the picked bots that are still here, then the ones it names. */
  const goesTo = recipients(picked, text, canAddress);
  const busy = sending || uploading > 0;
  const empty = !text.trim() && files.length === 0;

  const send = async () => {
    if (!dict.settled()) {
      sendAfterDictation.current = true; // re-issued once the spoken tail has landed
      return;
    }
    sendAfterDictation.current = false;
    const submitted = text;
    const body = submitted.trim();
    const sent = files;
    if ((!body && !sent.length) || sending || slots.current.inFlight > 0) return;
    // Only the picked ones: a bot the text names is addressed by the server from the text.
    const to = picked.filter((id) => canAddress.some((m) => m.id === id));
    const asked = goesTo;
    const names = sent.map((f) => f.stored);
    // Recorded before it leaves, as typed, so a message that goes missing can be restored.
    const record = appendSent({ text: submitted, attachments: names, session: `room:${roomId}` });
    setHistory(readSent());
    // Now, not when the answer arrives: a bot let go or picked while this one is on its way stays so.
    setPicked((have) => [...have, ...asked.filter((id) => !have.includes(id))]);
    setSending(true);
    try {
      const out = await api.postRoomMessage(roomId, body, to, names);
      if (record) confirmSent(record);
      if (!alive.current) return;
      setHistory(readSent());
      onPosted(out);
      if (!asked.length && canAddress.length) say(keep("rooms.composer.askedNobody"));
      // Clear only what was sent: text typed and files added while it was on its way stay.
      const now = draft.current;
      if (now === submitted) {
        setText("");
        setCaret(0);
      } else if (now.startsWith(submitted)) {
        setText(now.slice(submitted.length).trimStart());
      }
      setFiles((have) => {
        const kept = have.filter((f) => !names.includes(f.stored));
        slots.current.held = kept.length;
        return kept;
      });
    } catch (e) {
      if (!alive.current) return;
      onFail(e);
      if (e instanceof ApiError && e.status === 409) onRefused();
    } finally {
      if (alive.current) {
        setSending(false);
        boxRef.current?.focus();
      }
    }
  };

  useEffect(() => {
    if (!sendAfterDictation.current || dictFinalizing || !dict.settled()) return;
    void send();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-checked whenever dictation or the draft moves; `send` reads the latest state
  }, [dictFinalizing, dictListening, text]);

  /** A chip in the To row: pick the bot, or let it go. While an `@partial` is being typed the
   *  chip completes it by picking the bot, and the partial leaves the text. */
  const toggle = (member: RoomMember) => {
    const on = picked.includes(member.id);
    if (at) {
      const next = dropMention(text, caret);
      setText(next.text);
      setCaret(next.caret);
      if (!on) setPicked([...picked, member.id]);
      const box = boxRef.current;
      if (box) {
        box.focus();
        requestAnimationFrame(() => box.setSelectionRange(next.caret, next.caret));
      }
      return;
    }
    setPicked(on ? picked.filter((id) => id !== member.id) : [...picked, member.id]);
  };

  const attach = async (picked_: File[]) => {
    if (sending) {
      say(keep("rooms.composer.waitForSend"));
      return;
    }
    // Reserve slots NOW, before any await: a second paste racing this one sees them taken.
    const room = MAX_FILES - slots.current.held - slots.current.inFlight;
    const taken = picked_.slice(0, Math.max(0, room));
    if (taken.length < picked_.length) say(keep("rooms.composer.maxFiles", { max: String(MAX_FILES) }));
    if (!taken.length) return;
    slots.current.inFlight += taken.length;
    setUploading(slots.current.inFlight);
    let failure: Said = "";
    for (const file of taken) {
      try {
        const up = await api.upload(file);
        const stored = up.stored ?? uploadStoredName(up.path);
        if (!alive.current) return;
        slots.current.held += 1;
        setFiles((have) => [...have, { stored, name: up.name || fileName(stored) }]);
      } catch (e) {
        failure =
          e instanceof ApiError && e.status === 413
            ? keep("rooms.composer.tooLarge", { name: file.name })
            : problem(e, keep("rooms.composer.uploadFailed"));
      } finally {
        slots.current.inFlight -= 1;
        if (alive.current) setUploading(slots.current.inFlight);
      }
    }
    if (!alive.current) return;
    if (failure) say(failure);
    if (fileRef.current) fileRef.current.value = "";
  };

  const remove = (stored: string) =>
    setFiles((have) => {
      const kept = have.filter((f) => f.stored !== stored);
      slots.current.held = kept.length;
      return kept;
    });

  // A pasted file becomes an attachment; plain text is left to the box. A deferred clipboard
  // that delivers neither falls back to the async clipboard, as the other composers do.
  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (sending) {
      if (filesFromData(e.clipboardData).length) e.preventDefault();
      return;
    }
    const pasted = filesFromData(e.clipboardData);
    if (pasted.length) {
      e.preventDefault();
      void attach(pasted);
      return;
    }
    if (e.clipboardData?.getData("text/plain")) return;
    if (!Array.from(e.clipboardData?.items ?? []).some((i) => i.kind === "file")) return;
    e.preventDefault();
    void imageFilesFromAsyncClipboard().then(
      (fallback) => {
        if (fallback.length && alive.current) void attach(fallback);
      },
      () => undefined,
    );
  };

  /** Put text and files into the box: a fresh draft when the box is empty, else added to it. */
  const fill = (more: string, paths: readonly string[]) => {
    setText((have) => (have.trim() ? `${have.replace(/\s+$/, "")}\n\n${more}` : more));
    const next = [...files];
    let over = false;
    for (const p of paths) {
      const stored = uploadStoredName(p);
      if (next.some((f) => f.stored === stored)) continue;
      if (next.length + slots.current.inFlight >= MAX_FILES) over = true;
      else next.push({ stored, name: fileName(stored) });
    }
    slots.current.held = next.length;
    setFiles(next);
    if (over) say(keep("rooms.composer.maxFiles", { max: String(MAX_FILES) }));
    requestAnimationFrame(() => boxRef.current?.focus());
  };

  const toolsBusy = busy || dictating;
  const actions: KeyAction[] = [
    {
      id: "attach",
      aria: t("rooms.composer.attach"),
      title: t("rooms.composer.attach"),
      icon: <Paperclip size={16} />,
      disabled: sending || files.length + uploading >= MAX_FILES,
      run: () => fileRef.current?.click(),
    },
    ...(history.length > 0
      ? [
          {
            id: "history",
            aria: t("rooms.composer.sent"),
            title: t("rooms.composer.sentTitle", { n: String(history.length) }),
            icon: <History size={16} />,
            disabled: toolsBusy,
            run: () => {
              setHistory(readSent()); // another tab may have sent since we last looked
              setHistoryOpen(document.activeElement as HTMLElement);
            },
          },
        ]
      : []),
    {
      id: "templates",
      aria: t("rooms.composer.template"),
      title: t("rooms.composer.templateTitle"),
      icon: <BookMarked size={16} />,
      disabled: toolsBusy,
      run: () => setTemplatesOpen(document.activeElement as HTMLElement),
    },
  ];

  return (
    <form
      className={compose.compose}
      data-testid="room-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className={compose.fields}>
      {canAddress.length > 0 && (
        <div className={styles.toRow} role="group" aria-label={t("rooms.composer.to")} data-testid="room-to">
          <span className={styles.toLabel} aria-hidden="true">
            {t("rooms.composer.to")}
          </span>
          {offered.length === 0 ? (
            <span className={page.note}>{t("rooms.composer.noMatch", { query: at?.query ?? "" })}</span>
          ) : (
            offered.map((m) => {
              const on = goesTo.includes(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  className={styles.toChip}
                  aria-pressed={on}
                  // Named in the text: picked by what is typed, so the chip can't let go.
                  disabled={on && !picked.includes(m.id)}
                  onClick={() => toggle(m)}
                >
                  @{m.nickname}
                </button>
              );
            })
          )}
        </div>
      )}
      {(files.length > 0 || uploading > 0) && (
        <div className={compose.pills} aria-label={t("rooms.composer.attachments")} role="list">
          {files.map((f) => (
            <span
              key={f.stored}
              className={compose.pill}
              title={f.name}
              role="listitem"
              data-testid="room-attachment"
            >
              <span className={compose.pn}>{f.name}</span>
              <button
                type="button"
                className={styles.fileRemove}
                aria-label={t("rooms.composer.removeFile", { name: f.name })}
                disabled={sending}
                onClick={() => remove(f.stored)}
              >
                ×
              </button>
            </span>
          ))}
          {uploading > 0 && (
            <span className={compose.pill} role="listitem" data-testid="room-uploading">
              <span className={compose.pn}>{t("rooms.composer.uploading")}</span>
            </span>
          )}
        </div>
      )}
        <textarea
          ref={boxRef}
          className={compose.textarea}
          aria-label={t("rooms.composer.message")}
          rows={2}
          value={text}
          placeholder={canAddress.length ? t("rooms.composer.placeholder") : t("rooms.composer.placeholderNote")}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          data-testid="room-box"
        />
      </div>
      <div className={`${compose.row} ${pane.composeRow}`}>
        <div className={`${pane.composeTools} ${styles.tools}`}>
          <KeyBar actions={actions} />
          {canAddress.length > 0 && (
            <button
              type="button"
              className={pane.alwaysChip}
              aria-pressed={sendNow}
              title={t("rooms.composer.sendNowTitle")}
              onClick={() => onSendNow(!sendNow)}
              data-testid="room-send-now"
            >
              <Zap size={14} aria-hidden />
              <span className={pane.alwaysLabel}>{t("rooms.composer.sendNow")}</span>
            </button>
          )}
        </div>
        <span className={`${compose.spacer} ${pane.composeNote}`} role="status" data-testid="room-compose-note">
          {said(t, note)}
        </span>
        {dictSupported && (
          <button
            type="button"
            ref={micBtnRef}
            className={`${pane.micGlyph} ${
              dictListening
                ? `${compose.mic} ${compose.micOn}`
                : dictFinalizing
                  ? `${compose.mic} ${compose.micFinalizing}`
                  : compose.mic
            }`}
            aria-label={
              dictListening
                ? t("rooms.composer.micStopAria")
                : dictFinalizing
                  ? t("rooms.composer.micFinishingAria")
                  : t("rooms.composer.micStartAria")
            }
            aria-pressed={dictListening}
            aria-disabled={dictFinalizing || sending}
            title={
              dictListening
                ? t("rooms.composer.micStopTitle")
                : dictFinalizing
                  ? t("rooms.composer.micFinishingTitle")
                  : t("rooms.composer.micStartTitle")
            }
            disabled={sending}
            data-testid="room-mic"
            {...micHandlers}
          >
            <Mic size={16} aria-hidden />
          </button>
        )}
        <button
          type="submit"
          className={`${compose.send} shine`}
          disabled={busy || empty}
          data-testid="room-send"
        >
          <Send size={15} aria-hidden />
          <span className={pane.actionLabel}>
            {sending ? t("rooms.composer.sending") : sendLabel(goesTo.length)}
          </span>
        </button>
      </div>
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        data-testid="room-file-input"
        onChange={(e) => void attach(Array.from(e.target.files ?? []))}
      />
      {historyOpen && (
        <SentMessagesModal
          entries={history}
          currentSession={`room:${roomId}`}
          onRestore={(entry) => {
            setHistoryOpen(null);
            fill(entry.text, entry.attachments);
          }}
          onClose={() => setHistoryOpen(null)}
          returnFocusTo={historyOpen}
        />
      )}
      {templatesOpen && (
        // Insert only: a template with a secret field is delivered by the server into ONE
        // session, so the picker keeps Insert off for it and no secret reaches this box.
        <TemplatePickerModal
          onInsert={(tpl: Template, values: Record<string, string>) => {
            setTemplatesOpen(null);
            fill(
              substituteFields(tpl.body, tpl.fields, values),
              tpl.images.map((i) => i.path),
            );
          }}
          insertLabel={t("rooms.composer.insert")}
          insertTarget="message"
          onClose={() => setTemplatesOpen(null)}
          returnFocusTo={templatesOpen}
        />
      )}
    </form>
  );
}
