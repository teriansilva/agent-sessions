import { FileText, History, Image as ImageIcon, Paperclip, X, Zap } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { appendSent, confirmOperation, readSent, sentKey, type SentMessage } from "../lib/sentHistory";
import { PublicError, publicApi, type PublicSnapshot, type VisitorShare } from "./publicApi";
import styles from "./ShareViewer.module.css";

/** Attachments per message: the runtime takes at most four on a turn. */
const MAX_ATTACHMENTS = 4;
const IMAGE_TYPES = "image/png,image/jpeg,image/gif,image/webp";
export const EXPIRED_HINT = "An attachment expired. Re-attach it or remove it, then send.";

interface Pending {
  stored: string;
  /** The name the visitor picked it under (the server never stores it). */
  name: string;
  image: boolean;
  /** A picture picked on this page; a restored one has none. */
  preview: string | null;
  /** Restored, but this link no longer holds it (#2518): struck, offered "re-attach". */
  expired?: boolean;
}

/** The fallback label of an upload with no recorded name: the server's own ("shared-file.log"). */
function storedLabel(stored: string): string {
  return stored.replace(/^\d{8}-\d{6}(?:-\d+)?-/, "");
}

/** A `send` link's composer (#1404 P4).
 *
 *  Nobody types into a session anonymously: until the visitor names themselves the composer is a
 *  name field (mockup B5), with the note that a name is self-chosen. Then: text, images, Stop for
 *  the running turn, Send. A send that may have landed (network drop, 5xx) keeps its retry key, so
 *  sending the same words again is a no-op on the server rather than a second message. */
export function Composer({
  share,
  csrf,
  snap,
  onShare,
  onSent,
  onRecheck,
  refused,
  alwaysSendNow = false,
  onAlwaysSendNow,
  callButton,
}: {
  share: VisitorShare;
  csrf: string;
  snap: PublicSnapshot;
  onShare: (share: VisitorShare) => void;
  /** Re-read the view after a send or stop. Never throws: a failed re-read is the poll's job. */
  onSent: () => Promise<void>;
  onRecheck: () => Promise<void>;
  refused: (e: unknown) => boolean;
  /** Always send now (#2518): presses Send now for this link's own queued message only. */
  alwaysSendNow?: boolean;
  onAlwaysSendNow?: (on: boolean) => void;
  /** The link's Call button (#2518 P3), when it offers calls. */
  callButton?: ReactNode;
}) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(share.name ?? "");
  const [text, setText] = useState("");
  const [images, setImages] = useState<Pending[]>([]);
  const [busy, setBusy] = useState<"name" | "send" | "upload" | "stop" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const retry = useRef<{ key: string; identity: string } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  /** The expired attachment the next picked file replaces ("re-attach"). */
  const reattach = useRef<string | null>(null);
  /** Restored, or sent and refused as expired: the next view says which of these this link no
   *  longer holds. Only these: one uploaded meanwhile may not be in that view yet. */
  const checkHeld = useRef<Set<string> | null>(null);
  const historyKey = sentKey(share.link);
  const [history, setHistory] = useState<SentMessage[] | null>(null);
  const imagesRef = useRef(images);
  useEffect(() => {
    imagesRef.current = images;
  }, [images]);

  // Object URLs for previews are this page's to free.
  useEffect(
    () => () =>
      imagesRef.current.forEach((p) => {
        if (p.preview) URL.revokeObjectURL(p.preview);
      }),
    [],
  );

  const held = snap.held_uploads;
  useEffect(() => {
    const check = checkHeld.current;
    if (!check) return;
    checkHeld.current = null;
    const now = new Set(held ?? []);
    setImages((prev) => prev.map((p) => (check.has(p.stored) && !now.has(p.stored) ? { ...p, expired: true } : p)));
  }, [held]);

  const fail = (e: unknown, fallback: string) => {
    if (refused(e)) return;
    if (e instanceof PublicError && e.status === 403 && /name/.test(e.message)) {
      onShare({ ...share, name: null, name_required: true });
    }
    if (e instanceof PublicError && e.status === 403 && e.message === "bad csrf") {
      // The link was opened again in another tab, which replaced this tab's token: take the
      // current one, and let the visitor send again.
      void onRecheck();
      setError("This link was opened again in another tab. Send it again from here.");
      return;
    }
    setError(e instanceof PublicError && e.status > 0 ? e.message : fallback);
  };

  const saveName = async () => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy("name");
    setError(null);
    try {
      const r = await publicApi.setName(csrf, n);
      setRenaming(false);
      onShare(r.share);
    } catch (e) {
      fail(e, "Couldn’t save your name — try again.");
    } finally {
      setBusy(null);
    }
  };

  if (share.name_required || !share.name || renaming) {
    return (
      <form
        className={styles.composer}
        data-testid="share-name-form"
        onSubmit={(e) => {
          e.preventDefault();
          void saveName();
        }}
      >
        <label className={styles.label} htmlFor="share-name">
          Your name — shown with your messages
        </label>
        <div className={styles.row}>
          <input
            id="share-name"
            className={styles.input}
            value={name}
            maxLength={40}
            autoComplete="nickname"
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" className={styles.primary} disabled={!name.trim() || busy === "name"}>
            Continue
          </button>
          {renaming && (
            <button type="button" className={styles.ghost} onClick={() => setRenaming(false)}>
              Cancel
            </button>
          )}
        </div>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <p className={styles.hint}>
          You can watch without a name. To send messages, tell the owner who you are. Anyone can
          type any name, so it isn’t a verified identity.
        </p>
      </form>
    );
  }

  if (!snap.can_send) {
    return (
      <footer className={styles.viewOnly} data-testid="share-cannot-send">
        <b>CAN’T SEND RIGHT NOW</b> ·{" "}
        {snap.mission_held
          ? "A mission is driving this session, so it can be watched but not sent to."
          : "This session isn’t taking messages right now."}
      </footer>
    );
  }

  const takesFiles = !!snap.files;
  const canAttach = takesFiles || snap.images;
  const what = takesFiles ? "file" : "image";

  const upload = async (files: FileList | null) => {
    const target = reattach.current;
    reattach.current = null;
    if (!files || busy) return;
    setError(null);
    setBusy("upload");
    const room = MAX_ATTACHMENTS - images.length + (target ? 1 : 0);
    try {
      for (const file of Array.from(files).slice(0, target ? 1 : room)) {
        const r = await publicApi.upload(csrf, file, file.name);
        const image = r.image !== null && r.mime.startsWith("image/");
        const item: Pending = {
          stored: r.stored,
          name: file.name || storedLabel(r.stored),
          image,
          preview: image ? URL.createObjectURL(file) : null,
        };
        setImages((prev) =>
          target && prev.some((x) => x.stored === target)
            ? prev.map((x) => (x.stored === target ? item : x))
            : [...prev, item],
        );
      }
    } catch (e) {
      fail(e, `Couldn’t attach that ${what}.`);
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const remove = (p: Pending) => {
    if (p.preview) URL.revokeObjectURL(p.preview);
    setImages((prev) => prev.filter((x) => x.stored !== p.stored));
  };

  /** Sent messages → Restore: the words and the attachments back in the composer, as a fresh
   *  draft. An attachment this link no longer holds comes back EXPIRED, never dropped silently. */
  const restore = (entry: SentMessage) => {
    if (busy) return;
    const now = new Set(held ?? []);
    images.forEach((p) => {
      if (p.preview) URL.revokeObjectURL(p.preview);
    });
    setText(entry.text);
    setImages(
      entry.attachments.slice(0, MAX_ATTACHMENTS).map((stored, i) => ({
        stored,
        name: entry.labels?.[i] || storedLabel(stored),
        image: /-shared-image\.[a-z]+$/.test(stored),
        preview: null,
        expired: !now.has(stored),
      })),
    );
    // An unconfirmed send keeps its retry key: sent unchanged, the server answers the recorded
    // turn instead of taking it twice.
    retry.current =
      !entry.confirmed && entry.operation
        ? { key: entry.operation, identity: JSON.stringify([entry.text.trim(), entry.attachments]) }
        : null;
    setHistory(null);
    setError(null);
    // What this view says may be a poll old: the next one re-checks what was restored.
    if (entry.attachments.length > 0) {
      checkHeld.current = new Set(entry.attachments);
      void onSent();
    }
  };

  const send = async () => {
    const words = text.trim();
    if (!words || busy) return;
    if (images.some((p) => p.expired)) {
      setError(EXPIRED_HINT);
      return;
    }
    const submitted = text; // as typed: what the composer showed when Send was pressed
    const attachments = images.map((p) => p.stored);
    const identity = JSON.stringify([words, attachments]);
    if (!retry.current || retry.current.identity !== identity) {
      retry.current = { key: crypto.randomUUID(), identity };
    }
    const key = retry.current.key;
    // Recorded before it goes, once per retry key, so Restore has it even if the page goes too.
    if (!readSent(historyKey).some((e) => e.operation === key)) {
      appendSent(
        { text: submitted, attachments, labels: images.map((p) => p.name), session: null, operation: key },
        historyKey,
      );
    }
    setBusy("send");
    setError(null);
    try {
      await publicApi.turn(csrf, { client_key: key, text: words, attachments });
    } catch (e) {
      // A refusal (4xx) was not taken: a fresh key next time. Anything else may have landed, so
      // the same words keep the same key and the server answers the recorded turn.
      if (e instanceof PublicError && e.status >= 400 && e.status < 500) retry.current = null;
      fail(e, "That message may not have gone through — send it again to retry safely.");
      setBusy(null);
      if (e instanceof PublicError && /expired/.test(e.message)) {
        checkHeld.current = new Set(attachments); // the re-read says which one
        await onSent();
      }
      return;
    }
    confirmOperation(key, historyKey);
    // Sent. Only now is the draft cleared — and only what was sent: words typed while the send
    // was in flight stay (#1444 review). A failed re-read afterwards is not a failed send.
    retry.current = null;
    images
      .filter((p) => attachments.includes(p.stored))
      .forEach((p) => {
        if (p.preview) URL.revokeObjectURL(p.preview);
      });
    setImages((prev) => prev.filter((p) => !attachments.includes(p.stored)));
    // Words typed after Send was pressed are what remains; the sent part is not sent twice.
    setText((cur) => (cur.startsWith(submitted) ? cur.slice(submitted.length).trimStart() : cur));
    setBusy(null);
    await onSent();
  };

  const stop = async () => {
    if (!snap.active_turn || busy) return;
    setBusy("stop");
    setError(null);
    try {
      await publicApi.interrupt(csrf, snap.active_turn);
    } catch (e) {
      fail(e, "Couldn’t stop the current turn.");
      setBusy(null);
      return;
    }
    setBusy(null);
    await onSent();
  };

  const attachLabel = takesFiles ? "Attach files" : "Attach images";

  return (
    <form
      className={styles.composer}
      data-testid="share-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {history && (
        <section className={styles.sent} data-testid="share-sent" aria-label="Sent messages on this device">
          <p className={styles.sentHead}>Sent messages · this device</p>
          {history.length === 0 && <p className={styles.sentEmpty}>Nothing sent from this device yet.</p>}
          {history.length > 0 && (
            <ul className={styles.sentList}>
              {history.map((entry) => (
                <li key={entry.id} className={styles.sentRow}>
                  <span className={styles.sentText}>
                    {entry.text.trim() || "(no text)"}
                    {entry.attachments.length > 0 && (
                      <span className={styles.sentMeta}>
                        {" "}
                        · {entry.attachments.length} file{entry.attachments.length === 1 ? "" : "s"}
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className={styles.ghost}
                    disabled={busy !== null}
                    onClick={() => restore(entry)}
                  >
                    Restore
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {images.length > 0 && (
        <ul className={styles.pending} aria-label="Attachments">
          {images.map((p) => (
            <li key={p.stored} className={styles.pill} data-expired={p.expired ? "" : undefined}>
              {p.preview ? (
                <img src={p.preview} alt="" className={styles.pillThumb} />
              ) : p.image ? (
                <ImageIcon size={16} aria-hidden="true" />
              ) : (
                <FileText size={16} aria-hidden="true" />
              )}
              <span className={styles.pillName} title={p.name}>
                {p.name}
              </span>
              {p.expired && (
                <>
                  <span className={styles.pillTag}>expired</span>
                  <button
                    type="button"
                    className={styles.linkBtn}
                    disabled={busy !== null || !canAttach}
                    onClick={() => {
                      reattach.current = p.stored;
                      fileRef.current?.click();
                    }}
                  >
                    re-attach
                  </button>
                </>
              )}
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={`Remove ${p.name}`}
                onClick={() => remove(p)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className={styles.row}>
        <textarea
          className={`${styles.input} ${styles.textarea}`}
          aria-label="Message the agent"
          placeholder="Message the agent…"
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {snap.active_turn && (
          <button type="button" className={styles.ghost} disabled={busy !== null} onClick={() => void stop()}>
            Stop
          </button>
        )}
        <button type="submit" className={styles.primary} disabled={busy !== null || !text.trim()}>
          Send
        </button>
      </div>
      <div className={styles.composeTools}>
        {canAttach && (
          <>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={attachLabel}
              title={attachLabel}
              disabled={busy !== null || images.length >= MAX_ATTACHMENTS}
              onClick={() => {
                reattach.current = null;
                fileRef.current?.click();
              }}
            >
              <Paperclip size={16} aria-hidden="true" />
            </button>
            <input
              ref={fileRef}
              type="file"
              accept={takesFiles ? undefined : IMAGE_TYPES}
              multiple
              hidden
              data-testid="share-file-input"
              onChange={(e) => void upload(e.target.files)}
            />
          </>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Sent messages"
          title="Sent messages"
          aria-expanded={history !== null}
          onClick={() => setHistory(history ? null : readSent(historyKey))}
        >
          <History size={16} aria-hidden="true" />
        </button>
        {onAlwaysSendNow && (
          <button
            type="button"
            className={styles.alwaysChip}
            aria-pressed={alwaysSendNow}
            title={
              alwaysSendNow
                ? "Your queued messages go past the running turn as soon as they can"
                : "Send your queued messages past the running turn as soon as they can"
            }
            onClick={() => onAlwaysSendNow(!alwaysSendNow)}
          >
            <Zap size={16} aria-hidden="true" />
            <span className={styles.alwaysLabel}>Always send now</span>
          </button>
        )}
        {callButton}
      </div>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <p className={styles.hint}>
        Sending as <b>{share.name}</b> ·{" "}
        <button type="button" className={styles.linkBtn} onClick={() => setRenaming(true)}>
          change name
        </button>
      </p>
    </form>
  );
}
