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
import { Markdown } from "../components/structured/Markdown";
import { mentionAt } from "./mention";
import { Bars } from "./Turns";
import styles from "./ShareViewer.module.css";
import own from "./RoomVisitor.module.css";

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

function kindLabel(kind: PublicRoomMessage["author"]["kind"]): string {
  switch (kind) {
    case "bot":
      return "bot";
    case "visitor":
      return "visitor";
    case "peer":
      return "peer";
    default:
      return "host";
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
  const { share, csrf } = unlocked;
  const [room, setRoom] = useState<PublicRoom | null>(null);
  const [messages, setMessages] = useState<PublicRoomMessage[]>([]);
  const [moreBefore, setMoreBefore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const newest = useRef(0);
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
  }, []);

  /** The room's facts and what is new since the newest message read: page after page until the
   *  room's newest (a tab that was away may have missed more than one page), at most
   *  `CATCH_UP_PAGES` a tick; the next tick goes on from where this one stopped. */
  const refresh = useCallback(async () => {
    const [r, first] = await Promise.all([
      publicApi.room(),
      publicApi.roomMessages(newest.current > 0 ? { after: newest.current } : {}),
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
  }, [take]);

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
  const answering = (room?.members ?? []).filter((m) => m.kind === "bot" && m.answers_you);

  return (
    <>
      <header className={own.head} data-testid="room-visitor-head">
        <p className={own.headSub}>
          A room: people and bots in one conversation.
          {reconnecting && <span className={styles.reconnecting}> reconnecting…</span>}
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
              {loadingOlder ? "Loading…" : "Show earlier messages"}
            </button>
          </div>
        )}
        {!room && !reconnecting && (
          <p className={styles.muted} role="status">
            Loading the room…
          </p>
        )}
        {room && messages.length === 0 && <p className={styles.muted}>No messages yet.</p>}
        {messages.map((m) => (
          <section key={m.seq} className={styles.turn} data-seq={m.seq}>
            <div
              className={styles.block}
              data-author={m.author.kind === "bot" ? "agent" : m.author.kind === "visitor" ? "visitor" : m.author.kind === "peer" ? "peer" : "operator"}
            >
              <Avatar spec={avatarFor(m.author)} className={styles.avatar} />
              <p className={styles.who}>
                {m.author.name || "Someone"}
                <span className={own.kind} data-you={m.author.you ? "" : undefined}>
                  {m.author.you ? "you" : kindLabel(m.author.kind)}
                </span>
                <span aria-hidden="true">&nbsp;·&nbsp;</span>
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
            </div>
          </section>
        ))}
      </main>
      {working.length > 0 && (
        <div className={own.working} role="status" data-testid="room-visitor-working">
          <Bars />
          <span>
            {atNames(working)} {working.length === 1 ? "is" : "are"} working
          </span>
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
          <b>VIEW ONLY</b> · You can read this room.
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
  const [name, setName] = useState(share.name ?? "");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"name" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [posted, setPosted] = useState<string | null>(null);
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const box = useRef<HTMLTextAreaElement | null>(null);
  /** The key of a send that may have landed: the same words resend under it, never twice. */
  const retry = useRef<{ key: string; text: string } | null>(null);

  const fail = (e: unknown, fallback: string) => {
    if (refused(e)) return;
    if (e instanceof PublicError && e.status === 403 && /name/.test(e.message)) {
      onShare({ ...share, name: null, name_required: true });
    }
    if (e instanceof PublicError && e.status === 403 && e.message === "bad csrf") {
      void onRecheck();
      setError("This link was opened again in another tab. Send it again from here.");
      return;
    }
    if (e instanceof PublicError && e.status === 409) {
      setError("This room is archived: it can be read, not written in.");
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
      onShare(r.share);
    } catch (e) {
      fail(e, "Couldn’t save your name — try again.");
    } finally {
      setBusy(null);
    }
  };

  if (share.name_required || !share.name) {
    return (
      <form
        className={styles.composer}
        data-testid="room-visitor-name"
        onSubmit={(e) => {
          e.preventDefault();
          void saveName();
        }}
      >
        <label className={styles.label} htmlFor="room-visitor-name">
          Your name — shown with your messages in the room
        </label>
        <div className={styles.row}>
          <input
            id="room-visitor-name"
            className={styles.input}
            value={name}
            maxLength={40}
            autoComplete="nickname"
            onChange={(e) => setName(e.target.value)}
          />
          <button
            type="submit"
            className={styles.primary}
            disabled={!name.trim() || busy === "name"}
          >
            Continue
          </button>
        </div>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <p className={styles.hint}>
          You can read without a name. To write, say who you are. Anyone can type any name, so it
          isn’t a verified identity.
        </p>
      </form>
    );
  }

  if (!room.can_send) {
    return (
      <footer className={styles.viewOnly} data-testid="room-visitor-cannot-send">
        <b>CAN’T WRITE RIGHT NOW</b> · This room isn’t taking messages.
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
      const parts: string[] = [];
      if (r.woke.length) parts.push(`${atNames(r.woke)} will answer.`);
      if (r.skipped.length)
        parts.push(`${atNames(r.skipped)} ${r.skipped.length === 1 ? "doesn’t" : "don’t"} answer visitors.`);
      setPosted(parts.join(" ") || null);
      onPosted();
    } catch (e) {
      // A refusal (4xx) was not taken: a fresh key next time. Anything else may have landed.
      if (e instanceof PublicError && e.status >= 400 && e.status < 500) retry.current = null;
      fail(e, "That message may not have gone through — send it again to retry safely.");
    } finally {
      setBusy(null);
    }
  };

  return (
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
          <ul className={own.suggest} role="listbox" id="room-visitor-suggest" aria-label="Bots that answer you">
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
          aria-label={`Write in ${room.title || "the room"}`}
          placeholder="Write to the room… @ to address a bot"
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
          {busy === "send" ? "Sending…" : "Send"}
        </button>
      </div>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {posted && (
        <p className={own.posted} role="status" data-testid="room-visitor-posted">
          {posted}
        </p>
      )}
      <p className={own.answers} data-testid="room-visitor-answers">
        {answering.length > 0
          ? `Bots that answer you: ${atNames(answering.map((m) => m.name))}. Write @ and a name.`
          : "No bot here answers visitors; the people in the room read what you write."}{" "}
        Writing as <b>{share.name}</b>.
      </p>
    </form>
  );
}
