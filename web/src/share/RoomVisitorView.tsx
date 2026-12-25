import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Avatar, type AvatarSpec } from "../components/chat/Avatar";
import {
  PublicError,
  publicApi,
  type PublicRoom,
  type PublicRoomMember,
  type PublicRoomMessage,
  type PublicRoomPage,
  type Unlocked,
  type VisitorShare,
} from "./publicApi";
import { ReadBy } from "../components/chat/ReadBy";
import { readerRows, visitorReceipt } from "../components/chat/receipt";
import { useSeen } from "../components/chat/useSeen";
import { Markdown } from "../components/structured/Markdown";
import { mentionAt } from "./mention";
import { GuestBar, NameDialog } from "./NameDialog";
import { useNameStep } from "./useNameStep";
import { Bars } from "./Turns";
import { readerWords, roomReceiptWord } from "./receiptWords";
import styles from "./ShareViewer.module.css";
import own from "./RoomVisitor.module.css";
import { useViewerT } from "../lib/i18n/useViewerT";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";

/** A room's public link (#2527 P5): what someone opening it sees — the room's messages from the
 *  first one the link may show, who wrote each, and on a "Can write" link a message box.
 *
 *  Which bots answer a visitor is the server's rule (`answers_you`): the host's own bots set to
 *  answer everyone, never one that skips approvals, never a paired instance's bot. The box offers
 *  only those in its @ list and says so under it. A message and a name are text nodes; nothing a
 *  room member wrote is rendered as markup here.
 *
 *  Reads are polls: the room's facts and the messages after the newest one shown, every 3 s,
 *  slower while the tab is hidden or the server can't be reached. */
const POLL_MS = 3_000;
const HIDDEN_POLL_MS = 15_000;
const MAX_BACKOFF_MS = 15_000;
const RECHECK_MS = 30_000;
/** Forward pages one poll reads at most before it yields to the next tick. */
const CATCH_UP_PAGES = 10;

function kindLabel(t: (id: string) => string, kind: PublicRoomMessage["author"]["kind"]): string {
  switch (kind) {
    case "bot":
      return t("shareViewer.room.kind.bot");
    case "visitor":
      return t("shareViewer.room.kind.visitor");
    case "peer":
      return t("shareViewer.room.kind.peer");
    default:
      return t("shareViewer.room.kind.host");
  }
}

function avatarFor(a: PublicRoomMessage["author"]): AvatarSpec {
  if (a.kind === "bot") return { kind: "agent" };
  if (a.kind === "peer") return { kind: "peer" };
  return { kind: "who", name: a.name || "?" };
}

function merge(have: PublicRoomMessage[], more: PublicRoomMessage[]): PublicRoomMessage[] {
  const by = new Map<number, PublicRoomMessage>();
  for (const m of have) by.set(m.seq, m);
  for (const m of more) by.set(m.seq, m);
  return [...by.values()].sort((a, b) => a.seq - b.seq);
}

const clock = (at: number) =>
  new Date(at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const atNames = (list: string[]) => list.map((n) => `@${n}`).join(", ");

export function RoomVisitorView({
  unlocked,
  onShare,
  onGone,
  onExpired,
  onRecheck,
}: {
  unlocked: Unlocked;
  onShare: (share: VisitorShare) => void;
  onGone: () => void;
  onExpired: () => void;
  onRecheck: () => Promise<void>;
}) {
  const t = useViewerT();
  const { share, csrf } = unlocked;
  const [room, setRoom] = useState<PublicRoom | null>(null);
  const [messages, setMessages] = useState<PublicRoomMessage[]>([]);
  const [moreBefore, setMoreBefore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const newest = useRef(0);
  // Who has read how far (#2866): asked for once this visitor has a name, never for a viewer.
  const [reads, setReads] = useState<PublicRoomPage["reads"] | null>(null);
  const readsTag = useRef("");
  const named = share.mode === "send" && !!share.name;
  const scroller = useRef<HTMLElement | null>(null);
  const stick = useRef(true);

  /** A refusal that ends the visit: the link is gone (404) or the cookie ran out (401). */
  const refused = useCallback(
    (e: unknown) => {
      if (e instanceof PublicError && e.status === 404) {
        onGone();
        return true;
      }
      if (e instanceof PublicError && e.status === 401) {
        onExpired();
        return true;
      }
      return false;
    },
    [onGone, onExpired],
  );

  /** The cursor moves to where the page ENDS (`through`), never to the room's newest seq
   *  (`last_seq`): a page is bounded, so jumping to the high-water mark would skip the rest. */
  const take = useCallback((page: PublicRoomPage) => {
    if (page.messages.length) setMessages((have) => merge(have, page.messages));
    newest.current = Math.max(newest.current, page.through);
    if (page.reads) {
      readsTag.current = page.reads.tag;
      setReads(page.reads);
    }
  }, []);

  /** The room's facts and what is new since the newest message read: page after page until the
   *  room's newest (a tab that was away may have missed more than one page), at most
   *  `CATCH_UP_PAGES` a tick; the next tick goes on from where this one stopped. */
  const refresh = useCallback(async () => {
    const [r, first] = await Promise.all([
      publicApi.room(),
      publicApi.roomMessages({
        ...(newest.current > 0 ? { after: newest.current } : {}),
        ...(named ? { reads: readsTag.current } : {}),
      }),
    ]);
    setRoom(r);
    take(first);
    let page = first;
    for (let n = 1; n < CATCH_UP_PAGES && page.through < page.last_seq; n++) {
      const from = newest.current;
      page = await publicApi.roomMessages({ after: from });
      take(page);
      if (newest.current <= from) break; // no progress: leave it to the next tick
    }
  }, [take, named]);

  // The first read: the newest page, and whether older messages exist before it.
  useEffect(() => {
    let alive = true;
    void Promise.all([publicApi.room(), publicApi.roomMessages({})]).then(
      ([r, page]) => {
        if (!alive) return;
        setRoom(r);
        take(page);
        setMoreBefore(page.more_before);
      },
      (e: unknown) => {
        if (alive && !refused(e)) setReconnecting(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [take, refused]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    let backoff = 0;
    let checked = Date.now();
    const next = () =>
      backoff || (typeof document !== "undefined" && document.hidden ? HIDDEN_POLL_MS : POLL_MS);
    const tick = async () => {
      if (Date.now() - checked > RECHECK_MS) {
        checked = Date.now();
        await onRecheck();
        if (!alive) return;
      }
      try {
        await refresh();
        if (!alive) return;
        backoff = 0;
        setReconnecting(false);
      } catch (e) {
        if (!alive || refused(e)) return;
        setReconnecting(true);
        backoff = Math.min(MAX_BACKOFF_MS, (backoff || 1_000) * 2);
      }
      if (alive) timer = setTimeout(tick, next());
    };
    timer = setTimeout(tick, next());
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [refresh, refused, onRecheck]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  // How far this visitor has read; only someone with a name is recorded.
  const report = useCallback((seq: number) => publicApi.roomSeen(csrf, seq), [csrf]);
  useSeen(scroller, messages.length, named && room ? report : null, share.name ?? "");

  const older = async () => {
    const first = messages[0]?.seq;
    if (first === undefined || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await publicApi.roomMessages({ before: first });
      stick.current = false;
      setMessages((have) => merge(have, page.messages));
      setMoreBefore(page.more_before);
    } catch (e) {
      if (!refused(e)) setReconnecting(true);
    } finally {
      setLoadingOlder(false);
    }
  };

  const working = room?.working ?? [];
  const peersHere = (room?.members ?? []).some((m) => m.kind === "peer");
  const answering = (room?.members ?? []).filter((m) => m.kind === "bot" && m.answers_you);

  return (
    <>
      <header className={own.head} data-testid="room-visitor-head">
        <p className={own.headSub}>
          {t("shareViewer.room.lede")}
          {reconnecting && (
            <span className={styles.reconnecting}>
              {" "}
              {t("shareViewer.reconnecting")}
            </span>
          )}
        </p>
      </header>
      <main
        ref={scroller}
        className={styles.transcript}
        data-testid="room-visitor-transcript"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {moreBefore && messages.length > 0 && (
          <div className={own.older}>
            <button
              type="button"
              className={styles.ghost}
              disabled={loadingOlder}
              onClick={() => void older()}
              data-testid="room-visitor-older"
            >
              {loadingOlder ? t("shareViewer.room.loadingOlder") : t("shareViewer.room.showEarlier")}
            </button>
          </div>
        )}
        {!room && !reconnecting && (
          <p className={styles.muted} role="status">
            {t("shareViewer.room.loading")}
          </p>
        )}
        {room && messages.length === 0 && <p className={styles.muted}>{t("shareViewer.noMessages")}</p>}
        {messages.map((m) => {
          const receipt = visitorReceipt(m.seq, reads ?? null, peersHere);
          return (
          <section key={m.seq} className={styles.turn} data-seq={m.seq}>
            <div
              className={styles.block}
              data-author={m.author.kind === "bot" ? "agent" : m.author.kind === "visitor" ? "visitor" : m.author.kind === "peer" ? "peer" : "operator"}
            >
              <Avatar spec={avatarFor(m.author)} className={styles.avatar} />
              <p className={styles.who}>
                {m.author.name || t("shareViewer.room.someone")}
                <span className={own.kind} data-you={m.author.you ? "" : undefined}>
                  {m.author.you ? t("shareViewer.room.kind.you") : kindLabel(t, m.author.kind)}
                </span>
                <span aria-hidden="true">{"\u00a0·\u00a0"}</span>
                <time dateTime={new Date(m.at * 1000).toISOString()}>{clock(m.at)}</time>
              </p>
              {m.author.kind === "bot" ? (
                // A bot answers in Markdown: the same safe renderer as a session link's replies
                // (no raw HTML, no image loads, http(s)/mailto links only). People stay plain text.
                <div data-testid="room-visitor-markdown">
                  <Markdown text={m.text} />
                </div>
              ) : (
                <p className={styles.text}>{m.text}</p>
              )}
              {m.author.you && (
                <ReadBy
                  state={receipt}
                  label={roomReceiptWord(t, receipt)}
                  rows={readerRows(m.seq, reads?.people ?? [], [], (r) => r.name ?? t("shareViewer.receipt.host"))}
                  words={readerWords(t)}
                />
              )}
            </div>
          </section>
          );
        })}
      </main>
      {working.length > 0 && (
        <div className={own.working} role="status" data-testid="room-visitor-working">
          <Bars />
          <span>{t("shareViewer.room.working", { count: working.length, names: atNames(working) })}</span>
        </div>
      )}
      {share.mode === "send" && room && (
        <RoomComposer
          share={share}
          csrf={csrf}
          room={room}
          answering={answering}
          onShare={onShare}
          onRecheck={onRecheck}
          refused={refused}
          onPosted={() => {
            // The answer is an acknowledgement ({seq, at}), not a message: the read shows it,
            // shaped (author, redaction) like every other one.
            stick.current = true;
            void refresh().catch((e: unknown) => {
              if (!refused(e)) setReconnecting(true);
            });
          }}
        />
      )}
      {share.mode === "view" && (
        <footer className={styles.viewOnly} data-testid="room-visitor-view-only">
          {rich(t("shareViewer.room.viewOnly"), [(s) => <b>{s}</b>])}
        </footer>
      )}
    </>
  );
}

function RoomComposer({
  share,
  csrf,
  room,
  answering,
  onShare,
  onRecheck,
  refused,
  onPosted,
}: {
  share: VisitorShare;
  csrf: string;
  room: PublicRoom;
  answering: PublicRoomMember[];
  onShare: (share: VisitorShare) => void;
  onRecheck: () => Promise<void>;
  refused: (e: unknown) => boolean;
  onPosted: () => void;
}) {
  const t = useViewerT();
  const step = useNameStep({ csrf, share, onShare, refused, onRecheck });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"send" | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [posted, setPosted] = useState<Said[] | null>(null);
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const box = useRef<HTMLTextAreaElement | null>(null);
  /** The key of a send that may have landed: the same words resend under it, never twice. */
  const retry = useRef<{ key: string; text: string } | null>(null);
  // Every successful save of a name lands the visitor in the message box (#2759).
  useEffect(() => {
    if (step.focusTick) box.current?.focus();
  }, [step.focusTick]);

  const fail = (e: unknown, fallback: Said) => {
    if (refused(e)) return;
    if (e instanceof PublicError && e.status === 403 && /name/.test(e.message)) {
      onShare({ ...share, name: null, name_required: true });
    }
    if (e instanceof PublicError && e.status === 403 && e.message === "bad csrf") {
      void onRecheck();
      setError(keep("shareViewer.reopened"));
      return;
    }
    if (e instanceof PublicError && e.status === 409) {
      setError(keep("shareViewer.room.archived"));
      return;
    }
    setError(e instanceof PublicError && e.status > 0 ? e.said : fallback);
  };

  // One dialog for joining and for changing the name (#2759), rendered beside the composer so a
  // draft is never unmounted by it.
  const dialog = step.open ? (
    <NameDialog
      kind={step.open}
      where="room"
      reads
      name={step.name}
      onName={step.setName}
      saving={step.saving}
      error={step.error}
      onSave={() => void step.save()}
      onCancel={step.cancel}
      testId="room-visitor-name"
      inputId="room-visitor-name-input"
    />
  ) : null;

  if (share.name_required || !share.name) {
    return (
      <>
        <GuestBar what="room" reads onJoin={() => step.openDialog("join")} testId="room-visitor-guest-bar" />
        {dialog}
      </>
    );
  }

  if (!room.can_send) {
    return (
      <footer className={styles.viewOnly} data-testid="room-visitor-cannot-send">
        {rich(t("shareViewer.room.cannotWrite"), [(s) => <b>{s}</b>])}
      </footer>
    );
  }

  const at = mentionAt(text, caret);
  const options =
    at && dismissed !== at.start
      ? answering.filter((m) => m.name.toLowerCase().startsWith(at.query))
      : [];
  const open = options.length > 0;
  const chosen = Math.min(pick, Math.max(0, options.length - 1));

  const complete = (m: PublicRoomMember) => {
    if (!at) return;
    const next = `${text.slice(0, at.start)}@${m.name} ${text.slice(caret)}`;
    const pos = at.start + m.name.length + 2;
    setText(next);
    setCaret(pos);
    setPick(0);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(pos, pos);
    });
  };

  const send = async () => {
    const words = text.trim();
    if (!words || busy) return;
    if (!retry.current || retry.current.text !== words) {
      retry.current = { key: crypto.randomUUID(), text: words };
    }
    setBusy("send");
    setError(null);
    setPosted(null);
    try {
      const r = await publicApi.postRoomMessage(csrf, {
        text: words,
        client_key: retry.current.key,
      });
      retry.current = null;
      setText("");
      setCaret(0);
      const parts: Said[] = [];
      if (r.woke.length) parts.push(keep("shareViewer.room.willAnswer", { names: atNames(r.woke) }));
      if (r.skipped.length)
        parts.push(
          keep("shareViewer.room.skipped", { count: r.skipped.length, names: atNames(r.skipped) }),
        );
      setPosted(parts.length ? parts : null);
      onPosted();
    } catch (e) {
      // A refusal (4xx) was not taken: a fresh key next time. Anything else may have landed.
      if (e instanceof PublicError && e.status >= 400 && e.status < 500) retry.current = null;
      fail(e, keep("shareViewer.maybeNotSent"));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
    <form
      className={styles.composer}
      data-testid="room-visitor-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className={`${styles.row} ${own.composeWrap}`}>
        {open && (
          <ul className={own.suggest} role="listbox" id="room-visitor-suggest" aria-label={t("shareViewer.room.suggestAria")}>
            {options.map((m, i) => (
              <li
                key={m.id}
                role="option"
                aria-selected={i === chosen}
                className={own.option}
                onMouseDown={(e) => {
                  e.preventDefault();
                  complete(m);
                }}
              >
                @{m.name}
              </li>
            ))}
          </ul>
        )}
        <textarea
          ref={box}
          className={`${styles.input} ${styles.textarea}`}
          aria-label={
            room.title ? t("shareViewer.room.writeIn", { title: room.title }) : t("shareViewer.room.writeInRoom")
          }
          placeholder={t("shareViewer.room.placeholder")}
          rows={1}
          value={text}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? "room-visitor-suggest" : undefined}
          aria-autocomplete="list"
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setDismissed(null);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={(e) => {
            if (open) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPick((chosen + 1) % options.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setPick((chosen - 1 + options.length) % options.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                complete(options[chosen]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                if (at) setDismissed(at.start);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button
          type="submit"
          className={styles.primary}
          disabled={!text.trim() || busy === "send"}
          data-testid="room-visitor-send"
        >
          {busy === "send" ? t("shareViewer.room.sending") : t("shareViewer.send")}
        </button>
      </div>
      {error && (
        <p className={styles.error} role="alert">
          {said(t, error)}
        </p>
      )}
      {posted && (
        <p className={own.posted} role="status" data-testid="room-visitor-posted">
          {posted.map((p) => said(t, p)).join(" ")}
        </p>
      )}
      <p className={own.answers} data-testid="room-visitor-answers">
        {answering.length > 0
          ? t("shareViewer.room.answers", { names: atNames(answering.map((m) => m.name)) })
          : t("shareViewer.room.noAnswers")}{" "}
        {rich(t("shareViewer.room.writingAs", protect({ name: share.name })), [(s) => <b>{s}</b>])}{" "}
        <button type="button" className={styles.linkBtn} onClick={() => step.openDialog("rename")}>
          {t("shareViewer.changeName")}
        </button>
      </p>
    </form>
    {dialog}
    </>
  );
}
