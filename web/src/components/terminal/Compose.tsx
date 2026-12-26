import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowRightToLine,
  ArrowUp,
  Bookmark,
  BookMarked,
  CornerDownLeft,
  History,
  Mic,
  Paperclip,
  Pencil,
  Send,
  X,
} from "lucide-react";
import {
  type ClipboardEvent as ReactClipboardEvent,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { spliceToken } from "../../lib/pathToken";
import {
  imageFilesFromAsyncClipboard,
  imageFilesFromData,
} from "../../lib/clipboardImages";
import {
  type SentMessage,
  appendSent,
  confirmSent,
  readSent,
} from "../../lib/sentHistory";
import {
  assembleMessage,
  substituteFields,
  uploadStoredName,
} from "../../lib/templateMessage";
import type { Template, TemplateSendResult } from "../../types/api";
import { TemplatePickerModal } from "../templates/TemplatePickerModal";
import { SentMessagesModal } from "./SentMessagesModal";
import { bracketedPaste, KEYSEQ } from "../../lib/termKeys";
import { KeyBar, type KeyAction } from "./KeyBar";
import { DICTATION_FINALIZE_MS, useDictation } from "./useDictation";
// The dictation bounds moved with the lifecycle (#1332 Phase 3c); importers keep this path.
export { DICTATION_FINALIZE_MS, DICTATION_IDLE_STOP_MS } from "./useDictation";
import styles from "./Compose.module.css";

export interface Attachment {
  name: string;
  path: string;
}

/** The composed message is delivered as a bracketed paste followed by a separate Enter. The
 *  Enter must land in a LATER task than the paste, or the agent (e.g. Claude Code) can read the
 *  trailing \r as still inside the bracketed-paste buffer and leave the prompt typed but
 *  unsubmitted — the "I had to press Enter twice" bug. #180 split the \r into its own WS frame
 *  and #197 deferred it for attachments, but a same-tick text send still raced on slower/mobile
 *  links. So ALWAYS defer the Enter; attachments (async image-path ingestion) need a longer beat.
 *  ~60ms is imperceptible but reliably separates the PTY writes. */
const ENTER_DELAY_MS = 60;
const ENTER_DELAY_AFTER_ATTACHMENT_MS = 120;

/** Gap between the line-clear and the bracketed paste. The two must not arrive in one PTY read:
 *  claude 2.1.278 then holds a paste that carries an image path pending, and the first Enter
 *  finalises it instead of submitting (#1062). Measured against a live claude PTY, submission confirmed
 *  from its own transcript store — 0ms: 3/3 needed a second Enter (at BOTH 120ms and 1500ms Enter
 *  delays, so the Enter delay is not what decides it); 16ms, 40ms and 80ms: submitted on the first.
 *  The floor is below 16ms because what matters is that the writes fall in different reads, not
 *  that the agent gets time — 80ms is margin for a loaded host coalescing two frames into one
 *  server turn, and it is still imperceptible.
 *  This spacing makes separate reads very likely but does not guarantee them end to end: the
 *  server's `pump_in` (webterm.py) writes each frame as it arrives, so an event-loop stall past
 *  80ms or relay coalescing can re-join the two. Separating the writes server-side is #1070. */
export const CLEAR_DELAY_MS = 80;

/** Fresh-launch readiness hold (#533): how long a first Send waits for the booting agent's
 *  input to come live before giving up (keeping the draft + surfacing "not sent"). Generous —
 *  a loaded host has been observed taking ~10s to first paint. */
const READY_WAIT_MS = 20_000;

/** Debounce for the server-side compose draft (#477): long enough that a burst of typing is
 *  one PUT, short enough that a draft is safe within a beat of pausing. */
const DRAFT_SAVE_DEBOUNCE_MS = 700;

/** Stable signature of a draft's saved content (#477) — compared to skip redundant PUTs.
 *  Only the durable upload path identifies an attachment (name is cosmetic). */
const draftSignature = (text: string, attachments: Attachment[]): string =>
  JSON.stringify({ t: text, a: attachments.map((x) => x.path) });


/** Imperative handle for parents that want to push files into Compose from outside (e.g.
 *  Terminal forwarding a captured image paste, #157). */
/** A tap queued behind a dictation handoff (#792): the token AND where it was aimed. Carrying
 *  only the string threw the caret away, so a path tapped mid-sentence landed at the end. */
/** Move a queued coordinate across a splice that has already been applied.
 *
 *  Before the replaced range it is untouched; after it, it shifts by the length the splice added
 *  or removed; **strictly inside** it, it no longer points at anything that still exists, so it
 *  collapses to the caret the splice left behind.
 *
 *  The two boundaries are the whole difficulty, and they need to know WHICH endpoint they are
 *  (#809). A range is half-open `[start, end)`, so `from` and `to` each mean two different things
 *  depending on the side they are approached from:
 *
 *  * A later selection ENDING at `from` (`abc |def` with `def` consumed) is entirely before the
 *    splice and must stay there. Collapsing it to the caret stretched it over the text the splice
 *    had just inserted, and the second splice then deleted that text — `src/b.py src/a.py ghi`
 *    came back as `src/b.py ghi`.
 *  * A later selection STARTING at `to` is entirely after the splice, so it shifts by `delta`.
 *  * The SAME selection tapped twice has `start == from` **and** `end == to`, and both endpoints
 *    do belong inside a non-empty replaced range — so both still collapse to the caret and the
 *    second token lands where the first one left off (#792).
 *
 *  Hence: `start` is inside when `from <= p < to`, `end` is inside when `from < p <= to`. For an
 *  empty splice (`from === to`, a pure caret insert) neither is inside: `start` lands after the
 *  inserted token and `end` before it, and the caller's `end = max(end, start)` clamp turns that
 *  inverted pair into an insertion point after the token — which is the order the taps happened in.
 */
function rebasePosition(
  p: number,
  from: number,
  to: number,
  caret: number,
  delta: number,
  edge: "start" | "end",
): number {
  if (p < from) return p;
  if (p > to) return p + delta;
  // On a boundary: inside only if this endpoint's half-open side owns it.
  if (p === from && edge === "end") return p;
  if (p === to && edge === "start") return p + delta;
  return caret;
}

type PendingToken = {
  token: string;
  start: number;
  end: number;
  /** The caret sat at the END of the draft when the user tapped. That is "append", not "at
   *  offset N" — and the two stop being the same thing during a handoff, because dictation's
   *  trailing words arrive after the tap. Appending then means AFTER those words, which is the
   *  order they were actually spoken in; pinning offset N would wedge the path in front of speech
   *  that preceded it. A caret placed mid-sentence is a real position and is honoured as one. */
  atEnd: boolean;
};

export interface ComposeHandle {
  /** Open Compose (if collapsed) and upload the files as attachment pills — same flow as
   *  a textarea paste, regardless of focus or open state. */
  attachImages: (files: File[]) => void;
  /** Splice a ready-made token (a file path from the panel, #792) into the draft at the caret,
   *  replacing any selection. Never sends — the user still writes the sentence and presses send. */
  insertToken: (token: string) => void;
  /** Open the template picker (#905 P3), optionally on one template — the gallery's USE
   *  lands a session here with the template staged. Never sends. */
  openTemplates: (templateId?: string) => void;
  /** Offer a raw pty write (a keystroke typed into the terminal) to the composer's delivery
   *  fence. `true` = it fell inside an in-flight clear→paste→Enter window and is now HELD, to be
   *  written right after that Enter; `false` = nothing in flight, the caller writes it itself
   *  (#908 round 5). */
  deferInput: (data: string) => boolean;
}

/** What `sendPayload` resolves to (#905 P3). `delivered` means every frame — the clear, the
 *  bracketed paste and the deferred Enter — reached the socket; it never claims the agent read
 *  or submitted anything (the #619 honesty boundary). `not_ready` is the readiness gate giving
 *  up on a booting agent, `failed` a frame that found no open socket (or a Send superseded by a
 *  newer one), `empty` a payload with nothing to paste. */
export type SendOutcome = "delivered" | "not_ready" | "failed" | "empty";

export interface SendPayload {
  text: string;
  attachments: Attachment[];
}

/** What "Save as template" hands the gallery (#905 P3): the composer's or a recent's content. */
export interface TemplateDraft {
  body: string;
  images: Attachment[];
}

/** Mobile compose + action bar (the legacy bottom bar). The action row is a single collapsible
 *  group — up / down / return / tab / attach / collapse, overflowing into one "…" menu when narrow
 *  — followed by the mic (audio dictation) and the Send CTA (always last). Keystrokes + the composed
 *  message go to the PTY via `sendInput`. On desktop it stays collapsed by default; image pastes
 *  captured by the parent terminal call `attachImages` to expand it and add pills. */
export const Compose = forwardRef<
  ComposeHandle,
  {
    /** Send one frame to the PTY; returns whether it was actually delivered (socket OPEN). */
    sendInput: (d: string) => boolean;
    /** Id of the current socket (bumped on reconnect) — `send` uses it to avoid an empty submit
     *  when a reconnect splits its clear/paste/Enter frames (#287). Optional for older callers. */
    connEpoch?: () => number;
    /** Fresh-launch readiness gate (#533): `true` when the agent's input is live (the common
     *  case — delivery proceeds synchronously, sequencing unchanged), else a promise resolving
     *  true on readiness / false when `timeoutMs` expires. Input written into a booting agent
     *  is swallowed or mis-submitted, so the content send holds until this yields true.
     *  Optional — absent (older callers/tests) ⇒ always ready. */
    waitInputReady?: (timeoutMs: number) => true | Promise<boolean>;
    /** Whether the text field starts expanded (mobile) or collapsed to the bar (desktop). */
    defaultOpen?: boolean;
    /** Engine-qualified session key (`<engine>:<id>`) this box composes for, used to
     *  persist the draft server-side (#477). `null`/absent ⇒ drafts disabled (a not-yet-real
     *  `new-…` placeholder session has no metadata key — out of scope). */
    sessionId?: string | null;
    /** "Save as template" (#905 P3): hand the current draft, or a recent's content, to the
     *  gallery's editor. Absent ⇒ the affordance is not offered (older callers / tests). */
    onSaveAsTemplate?: (draft: TemplateDraft) => void;
    /** The picker's gallery links (#908 round 4): an in-app navigation, after the draft is flushed. */
    onOpenGallery?: (to: string) => void;
  }
>(function Compose(
  {
    sendInput,
    connEpoch,
    waitInputReady,
    defaultOpen = true,
    sessionId = null,
    onSaveAsTemplate,
    onOpenGallery,
  },
  ref,
) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [note, setNote] = useState<Said>("");
  // ONE pending clear for the note, cancelled on unmount (a 3 s timer outliving the composer set
  // state on a torn-down tree — CI: "window is not defined" in React's update path) and replaced
  // by a later note's (an older timer must not wipe a newer note early).
  const noteTimer = useRef<number | undefined>(undefined);
  const clearNoteAfter = (ms: number) => {
    window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => setNote(""), ms);
  };
  useEffect(() => () => window.clearTimeout(noteTimer.current), []);
  const fileRef = useRef<HTMLInputElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // #533: token guarding the fresh-launch readiness hold — a newer Send supersedes a pending one.
  const holdRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const sendChainRef = useRef<Promise<unknown>>(Promise.resolve()); // one send transaction at a time
  // The DELIVERY window — clear → paste → deferred Enter — is the part of a transaction no other
  // pty write may enter: a key-bar Up, or a keystroke typed into the terminal, landing between the
  // paste and its Enter replaces the paste while the transaction still confirms it (Hermes on
  // #908, round 5). Raw input arriving inside the window is held and written, in order, right
  // after the transaction's Enter. Outside the window — including a readiness hold, whose boot
  // prompt may be waiting for exactly that keystroke — it goes straight through.
  const deliveringRef = useRef(false);
  // `onDropped` is a held write's provenance: an upload's path that the socket never took is
  // restored as a visible attachment instead of vanishing (Hermes on #908, round 7).
  const pendingRawRef = useRef<{ data: string; onDropped?: () => void }[]>([]);
  const deferInput = (data: string, onDropped?: () => void): boolean => {
    if (!deliveringRef.current) return false;
    pendingRawRef.current.push({ data, onDropped });
    return true;
  };
  const rawInput = (data: string, onDropped?: () => void) => {
    if (deferInput(data, onDropped)) return;
    if (!sendInput(data)) onDropped?.();
  };
  // An unchanged composer snapshot already on its way is not sent twice: a second Send or Enter
  // inside the window joins the pending transaction instead of queuing a duplicate of it
  // (Hermes on #908, round 5).
  const pendingComposerRef = useRef<{ rev: number; turn: Promise<SendOutcome> } | null>(null);
  // Every committed edit bumps the revision. Value equality is not ownership (Hermes on #908,
  // round 7): edit A → B → A while a send of A waits, and the box holds a NEW A that the old send
  // must neither coalesce with nor clear. A send captures the revision and acts only on it.
  const revRef = useRef(0);
  useEffect(() => {
    revRef.current += 1;
  }, [text, attachments]);
  // #619: recoverable history of sent messages. Read lazily (localStorage) and refreshed on every
  // send / modal open, so a send from another tab shows up without a reload.
  const [history, setHistory] = useState<SentMessage[]>(() => readSent());
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyBtnRef = useRef<HTMLElement | null>(null);
  // #905 P3: the template picker. `preselect` carries the gallery's USE target.
  const [templatesOpen, setTemplatesOpen] = useState<{ preselect?: string } | null>(null);
  const templatesBtnRef = useRef<HTMLElement | null>(null);

  /** Path tokens queued behind a dictation handoff (#792). `stop()` is asynchronous and the
   *  engine may still deliver a buffered final result, so tokens are applied only once that tail
   *  has landed — see `insertToken`.
   *
   *  A QUEUE, not a slot: the handoff window is wide enough to tap twice, and "compare A and B"
   *  is the flow this feature exists for. A single slot silently dropped A. */
  const pendingTokensRef = useRef<PendingToken[]>([]);
  const pendingTokenTimerRef = useRef<number | undefined>(undefined);

  // Server-side draft (#477) bookkeeping. `dirty` flips true on the first user edit, so a
  // late GET /draft can't clobber text the user already typed; `loadToken` discards a load
  // whose session changed under it; `lastSaved` skips redundant PUTs; `saveTimer` is the
  // debounce; `latest`/`sid` feed the unmount flush without re-running it on every keystroke.
  const dirtyRef = useRef(false);
  /** Caret position owed to the textarea after an imperative insert (#792). The textarea is
   *  controlled, so the DOM only carries the new value after React commits — the caret is applied
   *  in an effect on `text` rather than guessed with a timer. */
  const pendingCaretRef = useRef<number | null>(null);
  const loadTokenRef = useRef(0);
  const lastSavedRef = useRef<string | null>(null);
  const saveTimerRef = useRef<number | undefined>(undefined);
  const latestRef = useRef({ text: "", attachments: [] as Attachment[] });
  // Draft PUTs are applied in the order they were issued: the server is last-writer-wins, so a
  // converge-time save of the held text completing AFTER the post-delivery clear would resurrect
  // a prompt that was already sent (Hermes on #908, round 7).
  const draftChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const sidRef = useRef<string | null>(sessionId);
  latestRef.current = { text, attachments };
  sidRef.current = sessionId;

  // Persist the current draft now (cancelling any pending debounce). Empty text + no
  // attachments clears it server-side. Skips a no-op when nothing changed since the last save.
  const flushDraft = useCallback(
    (t: string, a: Attachment[]) => {
      // The id is read at CALL time, never captured: a send held on readiness across the
      // placeholder → real converge settles with the closure it started in, and a clearing PUT
      // aimed at the old null id was a no-op — the just-sent text survived as the real session's
      // draft and a reload offered it again (Hermes on #908, round 6).
      const sid = sidRef.current;
      if (!sid) return;
      const sig = draftSignature(t, a);
      if (sig === lastSavedRef.current) return;
      lastSavedRef.current = sig;
      window.clearTimeout(saveTimerRef.current);
      const put = () =>
        api.saveDraft(sid, { text: t, attachments: a }).catch(() => {
          // fail-soft: a dropped save just means the draft isn't persisted this beat; the next
          // edit (or the unmount flush) retries. Re-arm so a transient failure isn't sticky.
          lastSavedRef.current = null;
        });
      draftChainRef.current = draftChainRef.current.then(put, put);
    },
    [],
  );

  // Clear the draft after a successful send: cancel any pending debounce and PUT an empty
  // draft so a trailing flush can't resurrect what the user just sent (Hermes).
  const clearDraft = () => {
    window.clearTimeout(saveTimerRef.current);
    dirtyRef.current = false;
    flushDraft("", []);
  };

  // Load the saved draft when the session this box composes for changes. The stale-load
  // guard (token + dirty) ensures a slow GET never overwrites newer local input.
  useEffect(() => {
    if (!sessionId) return;
    const token = ++loadTokenRef.current;
    const held = latestRef.current;
    if (held.text || held.attachments.length) {
      // The box already holds the operator's content: a `new-…` placeholder that just converged
      // to its real id (#908 round 5). Local wins, and it becomes this id's draft right now —
      // the debounce is gated on `dirty`, which the load below would have reset.
      dirtyRef.current = true;
      lastSavedRef.current = null;
      flushDraft(held.text, held.attachments);
      return;
    }
    dirtyRef.current = false;
    lastSavedRef.current = null;
    api
      .getDraft(sessionId)
      .then((d) => {
        if (loadTokenRef.current !== token || dirtyRef.current) return; // superseded / user typed
        const atts = d.attachments ?? [];
        lastSavedRef.current = draftSignature(d.text, atts);
        if (d.text || atts.length) {
          setText(d.text);
          setAttachments(atts);
          setOpen(true); // surface the restored draft even if collapsed by default (desktop)
        }
      })
      .catch(() => {
        /* fail-soft: no draft restore (offline / older server) */
      });
  }, [sessionId, flushDraft]);

  // Debounced auto-save on user edits. Gated on `dirty` so the mount-load's setText doesn't
  // echo straight back as a PUT; the signature check skips saves that change nothing.
  useEffect(() => {
    if (!sessionId || !dirtyRef.current) return;
    const sig = draftSignature(text, attachments);
    if (sig === lastSavedRef.current) return;
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(
      () => flushDraft(text, attachments),
      DRAFT_SAVE_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(saveTimerRef.current);
  }, [text, attachments, sessionId, flushDraft]);

  // Flush a pending draft on unmount (Terminal remounts on session switch) so the last edits
  // aren't lost. `[]` deps → cleanup runs only on real unmount, reading the latest via refs.
  useEffect(() => {
    return () => {
      const sid = sidRef.current;
      if (dirtyRef.current && sid) {
        const { text: t, attachments: a } = latestRef.current;
        if (draftSignature(t, a) !== lastSavedRef.current) {
          // Through the same ordered chain as every other write (Hermes on #908, round 8): a
          // direct PUT here could complete before a still-pending save of the previous
          // revision, which would then land last and win on the server.
          const put = () => api.saveDraft(sid, { text: t, attachments: a }).catch(() => {});
          draftChainRef.current = draftChainRef.current.then(put, put);
        }
      }
    };
  }, []);

  // Applies the caret owed by `insertToken`, after the commit that carries the new value.
  useEffect(() => {
    const caret = pendingCaretRef.current;
    if (caret == null) return;
    pendingCaretRef.current = null;
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(caret, caret);
  }, [text]);

  const grow = () => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, Math.round(window.innerHeight * 0.28))}px`;
  };

  // Push-to-talk dictation (#483 … #908), shared with the API session composer (#1332 Phase 3c).
  const dict = useDictation(
    {
      readDraft: () => text,
      writeDraft: (next) => {
        dirtyRef.current = true; // dictation is draftable content, just like typing
        setText(next);
        grow();
      },
      note: (message) => {
        setNote(message);
        clearNoteAfter(4000);
      },
      onAnchor: () => applyPendingTokens(),
      onKeyHold: () => setOpen(true),
      globalSpace: true,
    },
    open,
  );
  const dictTextRef = dict.textRef;
  const { listening, finalizing, micBtnRef } = dict;

  /** Drain every token queued behind a dictation handoff (#792).
   *
   *  Each tap is applied where the user aimed it, not at the end. The coordinates were captured
   *  against the draft as it stood at tap time; dictation's tail arrives appended, so a position
   *  taken before it stays valid — and it is clamped anyway, because the draft is not this
   *  function's to trust. Later taps are rebased by the length every earlier splice added, since
   *  their coordinates were captured against the pre-splice text too.
   */
  const applyPendingTokens = () => {
    if (!pendingTokensRef.current.length) return;
    const queued = pendingTokensRef.current.map((q) => ({ ...q }));
    pendingTokensRef.current = [];
    window.clearTimeout(pendingTokenTimerRef.current);
    let merged = dictTextRef.current;
    let caret = merged.length;
    for (let i = 0; i < queued.length; i += 1) {
      const q = queued[i];
      const from = q.atEnd
        ? merged.length
        : Math.min(Math.max(q.start, 0), merged.length);
      const to = q.atEnd
        ? merged.length
        : Math.min(Math.max(q.end, from), merged.length);
      const was = merged.length;
      const spliced = spliceToken(merged, from, to, q.token);
      merged = spliced.text;
      caret = spliced.caret;
      const delta = merged.length - was;
      // Rebase what is still queued, PIECEWISE. A single cumulative offset is wrong the moment a
      // splice REPLACES a selection: a second tap aimed at that same selection had both endpoints
      // shifted into the middle of the text just inserted, so it overwrote part of it (`src/a.py`
      // came back as `src/a`). A coordinate inside a replaced range no longer refers to anything —
      // it collapses to the caret after the replacement, which is where that selection now "is".
      for (let j = i + 1; j < queued.length; j += 1) {
        const later = queued[j];
        later.start = rebasePosition(later.start, from, to, caret, delta, "start");
        later.end = rebasePosition(later.end, from, to, caret, delta, "end");
      }
    }
    dictTextRef.current = merged;
    dirtyRef.current = true;
    setText(merged);
    pendingCaretRef.current = caret;
    grow();
  };

  /** The fallback when the engine never delivers `onend` (#792).
   *
   *  Applying the tokens is not enough on its own: the superseded recognizer is still live and
   *  still anchored on the PRE-insert draft, so one late buffered result rebuilds the draft from
   *  that old base and erases every path just written. So the session is retired here — dropped
   *  and replaced — rather than left running behind the text it no longer agrees with.
   *
   *  This is the one place a trailing result IS discarded, and deliberately: we waited
   *  `DICTATION_FINALIZE_MS` for it. The alternative is losing the user's paths to a session that
   *  may never speak again, which is worse than losing a tail that never arrived.
   */
  const forcePendingHandoff = () => dict.supersede();

  // #619: drop a recorded message back into the composer. It takes the SAME path as typing and the
  // attachment pills — mark dirty, then flush the draft immediately — or a restore made just before
  // a refresh / session switch would be lost again before the autosave debounce ever ran.
  const fillComposer = (nextText: string, atts: Attachment[]) => {
    setText(nextText);
    setAttachments(atts);
    dirtyRef.current = true;
    flushDraft(nextText, atts);
    setOpen(true); // the composer may be collapsed (desktop default) — surface what we filled
    requestAnimationFrame(() => {
      taRef.current?.focus();
      grow();
    });
  };
  const restoreSent = (entry: SentMessage) => {
    setHistoryOpen(false);
    fillComposer(
      entry.text,
      entry.attachments.map((path) => ({ name: path.split("/").pop() || path, path })),
    );
  };

  // #905 P3: a template's images are upload paths, exactly like a recent's attachments.
  const templateAttachments = (t: Template): Attachment[] =>
    t.images.map((i) => ({ name: uploadStoredName(i.path), path: i.path }));
  // INSERT = the Restore semantics: fill, mark dirty, flush the draft, focus; the operator
  // presses Send.
  const insertTemplate = (t: Template, values: Record<string, string>) => {
    setTemplatesOpen(null);
    fillComposer(substituteFields(t.body, t.fields, values), templateAttachments(t));
  };
  // Where focus returns when a modal closes. A chip may be inline or inside KeyBar's "…" overflow
  // menu — and that menu item UNMOUNTS the moment it is clicked, so returning focus to it lands
  // on a detached node (document.body). The stable "More keys" trigger stands in for it
  // (Hermes on #908, round 7).
  const modalTrigger = (): HTMLElement | null => {
    const el = document.activeElement as HTMLElement | null;
    if (el?.closest('[role="menu"]')) {
      return document.querySelector<HTMLElement>("button[data-keybar-more]") ?? el;
    }
    return el;
  };

  const saveDraftAsTemplate = (draft: TemplateDraft) => {
    if (!onSaveAsTemplate) return;
    // A fresh `new-…` placeholder has no session id yet, so the draft has nowhere to live:
    // `flushDraft` would be a no-op and the navigation would unmount the only copy. Say so
    // instead of losing it (Hermes on #908, round 4 addendum).
    if (!sessionId) {
      setNote(keep("terminal.compose.saveNeedsSession"));
      clearNoteAfter(4000);
      return;
    }
    // The composer's own content is flushed first so nothing is lost on the way to the editor.
    if (draft.body === text) flushDraft(text, attachments);
    onSaveAsTemplate(draft);
  };
  // A2: the picker's gallery links leave through the router, never a document navigation —
  // a full unload could abort the debounced draft PUT (Hermes on #908, round 4 addendum).
  const openGallery = (to: string) => {
    setTemplatesOpen(null);
    if (!sessionId && (text.trim() || attachments.length > 0)) {
      // No id yet (a `new-…` placeholder): the flush would be a no-op and the navigation would
      // unmount the only copy. Stay, and say why (Hermes on #908, round 5).
      setNote(keep("terminal.compose.galleryNeedsSession"));
      clearNoteAfter(4000);
      return;
    }
    flushDraft(text, attachments);
    onOpenGallery?.(to);
  };

  // ---- delivery: ONE seam, two callers (#905 P3) ----------------------------------------
  // `send()` is the composer's button; the template picker's SEND is the second caller. Both go
  // through `sendPayload`, which takes the payload EXPLICITLY — never the render-captured
  // `text`/`attachments` — and resolves only when the outcome is known. "Set state, then call
  // send()" would have pasted the old draft (Hermes on #905), and the usage bump needs a real
  // `delivered` to hang off. `fromComposer` decides whose state the failure paths restore and
  // whose the success path clears: the picker's send leaves the operator's draft untouched.
  const runSend = (
    payload: SendPayload,
    opts: { fromComposer: boolean },
    historyId: ReturnType<typeof appendSent>,
    rev: number,
  ): Promise<SendOutcome> =>
    new Promise<SendOutcome>((resolve) => {
      // Archive removes this composer while Terminal survives. A queued send must not call the
      // readiness hook after removal: that hook can now start an unarchived terminal (#2064).
      if (!mountedRef.current) {
        resolve("failed");
        return;
      }
      const savedText = payload.text; // restore exactly these if a (re)paste can't be delivered (#287)
      const savedAttachments = payload.attachments;
      // Every exit of a delivery releases the raw-input hold and writes what was held, in order,
      // after the transaction's own frames (#908 round 5).
      const settle = (outcome: SendOutcome) => {
        deliveringRef.current = false;
        const held = pendingRawRef.current;
        pendingRawRef.current = [];
        if (mountedRef.current) {
          for (const h of held) if (!sendInput(h.data)) h.onDropped?.();
        }
        resolve(outcome);
      };
      const cancelled = () => {
        if (mountedRef.current) return false;
        settle("failed");
        return true;
      };
      // The same helper the template editor's preview uses (#905): what the preview shows is,
      // by construction, what this paste carries.
      const msg = assembleMessage(
        savedText,
        savedAttachments.map((a) => a.path),
      );
      if (!msg) {
        if (!opts.fromComposer) {
          resolve("empty");
          return;
        }
        // Empty compose box (no trimmed text, no attachments): act as a bare Return so the Send
        // button — and Enter in the empty field — submit whatever the user typed DIRECTLY into the
        // console (#474). Just a single \r, like a real terminal keypress / the return chip:
        // NO Ctrl-A Ctrl-K clear, NO bracketed paste, NO deferred second Enter (those belong to the
        // content path and would erase or double-submit the console-typed prompt line). If the socket
        // is mid-reconnect (`sendInput` returns false) surface the same note instead of dropping it.
        if (!sendInput(KEYSEQ.enter)) {
          setNote(keep("terminal.compose.reconnecting"));
          clearNoteAfter(3000);
        }
        resolve("empty");
        return;
      }
      // `historyId` was recorded by `sendPayload` when this payload was ACCEPTED (#619; Hermes on
      // #908, round 4) — unconfirmed; the deferred Enter below flips it.

      // A (re)paste that didn't reach the socket means the message isn't there — restore the composer
      // and surface why, and (the caller) must NOT submit a bare Enter (that's the empty-turn bug).
      const abortNotDelivered = (
        why: Said = keep("terminal.compose.reconnecting"),
        outcome: SendOutcome = "failed",
      ) => {
        if (opts.fromComposer) {
          const live = latestRef.current;
          if (revRef.current === rev) {
            setText(savedText);
            setAttachments(savedAttachments);
            // #477: the turn wasn't submitted — guarantee the restored content is persisted (it may
            // not have been debounce-saved yet, and a later clear must not win), so a reload / session
            // switch keeps the draft. flushDraft is a no-op when the server already holds this content.
            dirtyRef.current = true;
            flushDraft(savedText, savedAttachments);
          } else {
            // A revision typed after this send was queued (the chain below) is newer than the
            // payload and wins; the unsent payload stays recoverable from the history ring,
            // unconfirmed (#619; Hermes on #908, round 3).
            dirtyRef.current = true;
            flushDraft(live.text, live.attachments);
          }
        }
        setNote(why);
        clearNoteAfter(3000);
        settle(outcome);
      };
      const deliver = () => {
        deliveringRef.current = true;
        // Clear the prompt line (Ctrl-A, Ctrl-K) so leftover input doesn't mix in, then bracketed-
        // paste the message, then submit the Enter as a SEPARATE, DEFERRED frame.
        // (#180) The original form bundled ``bracketedPaste(msg) + KEYSEQ.enter`` into one WS frame
        // → one PTY write → one read, so the agent could read the trailing ``\r`` as still inside the
        // bracketed-paste buffer and leave the prompt typed but unsubmitted. Splitting the ``\r``
        // into its own frame made it a discrete keystroke after the paste-end marker.
        // (#197) Even split, an attachment's async image-path ingestion still raced an immediate
        // Enter and dropped it, so the Enter was deferred for attachments.
        // (#226) A same-tick text send still raced on slower/mobile links — you had to press Enter
        // twice. So ALWAYS defer the Enter into a later task: text uses ENTER_DELAY_MS, attachments
        // the longer ENTER_DELAY_AFTER_ATTACHMENT_MS.
        // (#1062) The CLEAR has the same boundary problem: a clear landing in the same PTY read as a
        // paste that carries an image path leaves the paste pending on claude 2.1.278, and no Enter
        // delay helps. It gets its own task too — see CLEAR_DELAY_MS. The client spacing makes
        // separate reads very likely, not certain; the server-side guarantee is #1070.
        const enterDelay =
          savedAttachments.length > 0
            ? ENTER_DELAY_AFTER_ATTACHMENT_MS
            : ENTER_DELAY_MS;
        // The Enter is deferred so the agent reads it as a discrete keystroke AFTER the paste-end
        // marker (#180/#226). A reconnect can land in ANY gap: a frame written to the now-dead
        // socket is not on the fresh one, so a bare Enter there would submit an EMPTY turn (#287).
        // Every step therefore gates on the socket id and restarts the attempt when it moved.
        const submitEnter = (epoch: number | undefined) => {
          if (cancelled()) return;
          if (epoch !== undefined && connEpoch?.() !== epoch) {
            redeliver();
            return;
          }
          // #477/#287: the turn is only actually submitted once this Enter reaches the socket. If it
          // doesn't deliver, the message was NOT sent — restore + re-persist the draft (abort) rather
          // than clearing it. Previously the composer + server draft were cleared synchronously before
          // this point, so a dropped final Enter lost both the message and the draft (Hermes #480).
          if (!sendInput(KEYSEQ.enter)) {
            abortNotDelivered();
            return;
          }
          // Delivered: every frame reached the socket. Flip the history entry out of UNCONFIRMED —
          // which asserts delivery to the SOCKET, never that the agent processed the turn (#619).
          if (historyId) {
            confirmSent(historyId);
            setHistory(readSent());
          }
          if (opts.fromComposer) {
            // Clear only what was SENT. A send can be queued behind another transaction (the
            // chain below), and a revision typed meanwhile is newer than this payload: it stays,
            // in the box and as the draft (Hermes on #908, round 3). Unchanged content — the
            // common, unqueued case — clears the composer AND the server draft (a just-sent turn
            // must not linger as a draft; clearDraft cancels any pending debounce so a trailing
            // flush can't resurrect it).
            const live = latestRef.current;
            if (revRef.current === rev) {
              setText("");
              setAttachments([]);
              clearDraft();
              if (taRef.current) taRef.current.style.height = "auto";
            } else {
              dirtyRef.current = true;
              flushDraft(live.text, live.attachments);
            }
          }
          settle("delivered");
        };
        // One attempt = clear → CLEAR_DELAY_MS → paste → enterDelay → Enter, each write in its own
        // task. The clear→paste gap is load-bearing and is NOT a slow-link allowance: measured on
        // claude 2.1.278, a clear landing in the SAME PTY read as a paste that carries an image
        // path leaves that paste pending, and the first Enter finalises it instead of submitting —
        // the "I had to press Enter twice" bug. No Enter delay fixes it (1500ms behaves exactly
        // like 120ms, 3/3); spacing the clear off the paste does (3/3). Same shape as #180's split
        // of the trailing \r, applied to the boundary that was never split.
        let restarts = 1;
        const attempt = () => {
          if (cancelled()) return;
          // Clear the prompt line (Ctrl-A, Ctrl-K) so leftover console input can't mix in.
          sendInput(KEYSEQ.ctrla + KEYSEQ.ctrlk);
          const epoch = connEpoch?.();
          setTimeout(() => {
            if (cancelled()) return;
            if (epoch !== undefined && connEpoch?.() !== epoch) {
              redeliver();
              return;
            }
            // If the socket is mid-reconnect the paste WON'T deliver (`sendInput` returns false) —
            // do NOT fire a bare Enter later. Keep the text so the user can resend, and say why.
            if (!sendInput(bracketedPaste(msg))) {
              abortNotDelivered();
              return;
            }
            // Captured HERE, not inside the timer: read at Enter time it would be compared
            // against itself and no reconnect could ever be detected.
            const pasteEpoch = connEpoch?.();
            setTimeout(() => submitEnter(pasteEpoch), enterDelay);
          }, CLEAR_DELAY_MS);
        };
        // A reconnect restarts the attempt on the fresh socket — safe precisely because an attempt
        // BEGINS with the clear, so a restart cannot double the text. Once only: a second reconnect
        // aborts with the draft intact rather than risking an empty turn (#287).
        const redeliver = () => {
          if (restarts-- <= 0) {
            abortNotDelivered();
            return;
          }
          attempt();
        };
        attempt();
      };
      // Fresh-launch readiness hold (#533): input written into a still-booting agent is swallowed
      // (the composed text) or mis-submitted (the incident's first turn was the literal Ctrl-A of
      // the clear). `true` — the common case, including every attach to a running session — keeps
      // the delivery fully synchronous so the established frame sequencing is untouched. Otherwise
      // hold visibly, deliver on readiness, and give up (draft intact) when the bounded wait fails.
      const ready = waitInputReady?.(READY_WAIT_MS) ?? true;
      if (ready === true) {
        deliver();
        return;
      }
      const token = ++holdRef.current;
      setNote(keep("terminal.compose.waiting"));
      void ready.then((ok) => {
        if (!mountedRef.current || holdRef.current !== token) {
          resolve("failed"); // removed (archive / navigation), or superseded by a newer Send
          return;
        }
        if (!ok) {
          abortNotDelivered(keep("terminal.compose.notReady"), "not_ready");
          return;
        }
        setNote("");
        deliver();
      });
    });

  // ONE transaction at a time (Hermes on #908, round 2). A delivery is three frames spread over
  // up to CLEAR_DELAY_MS + ENTER_DELAY_AFTER_ATTACHMENT_MS (twice that if a reconnect restarts
  // the attempt), and a second caller starting inside that window
  // interleaves them: `clear, paste(A), clear, paste(B), Enter, Enter` submits B, erases A, then
  // submits an empty turn — while A still resolved `delivered` and bumped its usage. So every
  // entry point — the button, Enter in the box, the bare-Enter path, the picker's SEND — queues
  // behind the in-flight transaction and starts only once its outcome is known. Each payload
  // was captured by its caller at call time, so a queued send pastes what was asked for.
  const sendPayload = (
    payload: SendPayload,
    opts: { fromComposer: boolean },
  ): Promise<SendOutcome> => {
    // #619: recorded at ACCEPTANCE, not when the transaction reaches the head of the chain. A
    // payload queued behind a readiness hold exists nowhere else — a navigation or reload before
    // the hold settles must still find it in the sent ring (Hermes on #908, round 4). Recorded
    // unconfirmed; the transaction's Enter confirms it. Fail-soft: a null id (no localStorage /
    // quota) just means no safety net, never a blocked send. An empty payload (the bare-Enter
    // path) records nothing, as before.
    const msg = assembleMessage(
      payload.text,
      payload.attachments.map((a) => a.path),
    );
    const rev = revRef.current;
    const owned = opts.fromComposer && !!msg;
    if (owned && pendingComposerRef.current?.rev === rev) return pendingComposerRef.current.turn;
    const historyId = msg
      ? appendSent({
          text: payload.text,
          attachments: payload.attachments.map((a) => a.path),
          session: sessionId,
        })
      : null;
    if (msg) setHistory(readSent());
    const turn = sendChainRef.current.then(() => runSend(payload, opts, historyId, rev));
    sendChainRef.current = turn.catch(() => undefined);
    if (owned) {
      pendingComposerRef.current = { rev, turn };
      const done = () => {
        if (pendingComposerRef.current?.turn === turn) pendingComposerRef.current = null;
      };
      void turn.then(done, done);
    }
    return turn;
  };

  // Send must not snapshot the draft while dictation still owes it words (Hermes on #908,
  // round 7): after a push-to-talk release the engine delivers its buffered final result before
  // `onend` closes the finalizing window, and a token inserted during a live dictation waits
  // behind `recognizer.stop()`. Either way the click is HELD and re-issued by the effect below
  // once the draft has settled — the payload is captured then, not now.
  const sendAfterDictationRef = useRef(false);
  // Settled = no recognizer at all (an ACTIVE hold still owes its final result too — Hermes on
  // #908, round 8), no finalizing window, and no token waiting behind `stop()`.
  // …and no hold in progress at all — `dictWanted` is set before the mic grant resolves, so a
  // pending grant has no recognizer yet and would arm one right after the send (Hermes on
  // #908, round 9).
  const dictationSettled = () => dict.settled() && pendingTokensRef.current.length === 0;
  const sendPayloadRef = useRef(sendPayload);
  sendPayloadRef.current = sendPayload;
  const send = () => {
    if (!dictationSettled()) {
      sendAfterDictationRef.current = true;
      setNote(keep("terminal.compose.finishingDictation"));
      // A hold still down: end capture the way letting go would, so the engine delivers its
      // tail and `onend` (or the bounded finalization timeout) settles the draft. A hold whose
      // mic grant is still pending has nothing to deliver: the release cancels the grant token
      // (no recognizer may start after the send) and the draft is settled right here.
      if (!dict.finalizingNow()) dict.release();
      if (dictationSettled()) {
        sendAfterDictationRef.current = false;
        setNote("");
        void sendPayload({ text, attachments }, { fromComposer: true });
      }
      return;
    }
    void sendPayload({ text, attachments }, { fromComposer: true });
  };
  useEffect(() => {
    if (!sendAfterDictationRef.current) return;
    if (finalizing || !dictationSettled()) return;
    sendAfterDictationRef.current = false;
    setNote("");
    void sendPayloadRef.current({ text, attachments }, { fromComposer: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-checked whenever dictation or the draft moves; `dictationSettled` reads refs
  }, [finalizing, listening, text, attachments]);

  // The picker's SEND: the assembled template goes through the seam with an explicit payload;
  // the operator's draft is left alone; the usage bump fires on `delivered` alone and is
  // bookkeeping — it never blocks or reports on the send (#905 §3/§5).
  const sendTemplate = async (t: Template, values: Record<string, string>) => {
    setTemplatesOpen(null);
    const outcome = await sendPayload(
      { text: substituteFields(t.body, t.fields, values), attachments: templateAttachments(t) },
      { fromComposer: false },
    );
    if (outcome === "delivered") {
      void api.markTemplateUsed(t.id).catch(() => {});
    }
  };

  // A template with SECRET fields was sent by the server (#1090 Phase 2): nothing went through
  // this composer's socket, so there is no transaction to confirm — the history records the
  // MASKED text the route answered with, already confirmed (the server's writes completed).
  // Never the values: the browser never had the stored secrets, and the typed-once ones are
  // not kept.
  const recordServerSent = (result: TemplateSendResult) => {
    setTemplatesOpen(null);
    const id = appendSent({ text: result.masked, attachments: [], session: sessionId });
    if (id) confirmSent(id);
    setHistory(readSent());
    setNote(keep("terminal.compose.sent"));
    clearNoteAfter(2000);
  };

  const uploadFiles = async (files: File[], forceAttachment = false) => {
    if (!files.length) return;
    setNote(keep("terminal.compose.uploading"));
    try {
      for (const file of files) {
        const up = await api.upload(file);
        if (open || forceAttachment) {
          dirtyRef.current = true; // #477: an attached image is draftable content
          setAttachments((prev) => [...prev, { name: up.name, path: up.path }]);
        } else {
          // Collapsed: the path is pasted straight into the console — through the delivery
          // fence, so an upload landing inside a template's paste→Enter window cannot splice
          // itself into that paste (Hermes on #908, round 6).
          rawInput(bracketedPaste(up.path) + " ", () => {
            // The console did not take it (a dead socket, mid-delivery or not): keep it in
            // sight as an attachment rather than losing the upload.
            setOpen(true);
            dirtyRef.current = true;
            setAttachments((prev) => [...prev, { name: up.name, path: up.path }]);
            setNote(keep("terminal.compose.uploadKept"));
            clearNoteAfter(4000);
          });
        }
      }
      setNote("");
    } catch {
      setNote(keep("terminal.compose.uploadFailed"));
      clearNoteAfter(3000);
    }
    if (fileRef.current) fileRef.current.value = "";
  };

  const pickFiles = (files: FileList | null) =>
    uploadFiles(Array.from(files ?? []));

  // External path (#157): the parent terminal forwards a captured image paste here. Open
  // Compose if it was collapsed (desktop default) and always upload as an attachment pill,
  // so the user actually sees the screenshot landed.
  useImperativeHandle(ref, () => ({
    deferInput,
    openTemplates: (templateId?: string) => {
      templatesBtnRef.current = null;
      setTemplatesOpen({ preselect: templateId });
    },
    attachImages: (files: File[]) => {
      if (!files.length) return;
      if (!open) setOpen(true);
      void uploadFiles(files, true);
    },
    insertToken: (token: string) => {
      if (!token) return;
      if (!open) setOpen(true);
      // A LIVE dictation gets a LOSSLESS handoff, not a swap. Dropping the old recognizer's
      // handlers before `stop()` looks equivalent and is not: `stop()` is asynchronous and the
      // engine may still deliver a buffered final result — this file already models that with
      // `deferEnd` — so those words would be captured, then silently thrown away.
      //
      // Instead the token is QUEUED, the recognizer is left fully wired, and `stop()` ends
      // capture while keeping the tail (the same shape as `releaseDictation`, #738). The tail
      // lands through the normal `onresult`, the session ends, and the re-arm applies the token
      // on top of the reconciled draft. Dictation intent is untouched, so the mic stays lit.
      // Captured BEFORE the branch: both paths owe the user the caret they aimed at.
      const ta = taRef.current;
      const start = ta ? ta.selectionStart : text.length;
      const end = ta ? ta.selectionEnd : text.length;
      if (dict.hasRecognizer()) {
        // Queue, never overwrite: a second tap inside the handoff window is an ordinary thing to
        // do, and it must add to the draft rather than replace what the first one put there.
        const first = pendingTokensRef.current.length === 0;
        pendingTokensRef.current.push({
          token,
          start,
          end,
          atEnd: start === end && start >= text.length,
        });
        // If the engine never delivers `onend`, the tokens must not be lost with it.
        window.clearTimeout(pendingTokenTimerRef.current);
        pendingTokenTimerRef.current = window.setTimeout(
          forcePendingHandoff,
          DICTATION_FINALIZE_MS,
        );
        // Only the first tap asks the engine to stop; after that the handoff is already running.
        if (first && !dict.stopCapture()) applyPendingTokens(); // no session to hand off from
        return;
      }
      // Collapsed (no textarea yet) ⇒ the captured positions are the draft end, so this appends.
      const { text: next, caret } = spliceToken(text, start, end, token);
      dirtyRef.current = true; // an inserted path is draftable content, exactly like typing
      dictTextRef.current = next; // so a later dictation press anchors on the full draft
      setText(next);
      pendingCaretRef.current = caret;
      grow();
    },
  }));

  // Paste an image (screenshot) into the compose box → upload it like an attachment
  // instead of letting the textarea swallow the (empty) text. Plain-text paste is left
  // to the textarea (#135). When the DataTransfer yields no usable file AND no text —
  // deferred clipboard backends (observed: Windows Chrome 149) can deliver exactly that
  // for a real image paste — fall back to reading the async clipboard inside the same
  // gesture instead of silently doing nothing (#530).
  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const images = imageFilesFromData(e.clipboardData);
    if (images.length) {
      e.preventDefault();
      void uploadFiles(images);
      return;
    }
    if (e.clipboardData?.getData("text/plain")) return; // normal text paste — textarea handles it
    const hadFileKind = Array.from(e.clipboardData?.items ?? []).some(
      (i) => i.kind === "file",
    );
    e.preventDefault(); // nothing would have pasted anyway
    void imageFilesFromAsyncClipboard().then((fallback) => {
      if (fallback.length) {
        void uploadFiles(fallback);
      } else if (hadFileKind) {
        // The event claimed to carry a file we couldn't read anywhere — say so instead of
        // leaving the paste a dead keystroke.
        setNote(keep("terminal.compose.clipboardFailed"));
        clearNoteAfter(3000);
      }
    });
  };

  // Hide the mic entirely where the browser has no speech engine (e.g. Firefox) — a natural empty
  // state, no feature flag (#483). Re-read each render so a test stub installed on `window` is seen.
  const speechSupported = dict.supported;

  // The single collapsible group (#487), in order: up, down, left, right, return, esc, tab,
  // attach, and — when open — collapse. Everything else (mic, Send) sits inline to the right;
  // no second menu.
  const keyActions: KeyAction[] = [
    {
      id: "up",
      aria: t("terminal.keys.up"),
      title: t("terminal.keys.up"),
      icon: <ArrowUp size={16} />,
      run: () => rawInput(KEYSEQ.up),
    },
    {
      id: "down",
      aria: t("terminal.keys.down"),
      title: t("terminal.keys.down"),
      icon: <ArrowDown size={16} />,
      run: () => rawInput(KEYSEQ.down),
    },
    {
      id: "left",
      aria: t("terminal.keys.left"),
      title: t("terminal.keys.left"),
      icon: <ArrowLeft size={16} />,
      run: () => rawInput(KEYSEQ.left),
    },
    {
      id: "right",
      aria: t("terminal.keys.right"),
      title: t("terminal.keys.right"),
      icon: <ArrowRight size={16} />,
      run: () => rawInput(KEYSEQ.right),
    },
    {
      id: "enter",
      aria: t("terminal.keys.return"),
      title: t("terminal.keys.return"),
      icon: <CornerDownLeft size={16} />,
      // Through the delivery fence like every other raw key (#908 rounds 4-5): a bare Return
      // inside another send's paste→Enter window would submit that paste early and leave its own
      // Enter to submit an empty turn. Outside the window — a boot prompt during a readiness
      // hold, say — it goes straight through, because that prompt may be waiting for it.
      run: () => rawInput(KEYSEQ.enter),
    },
    {
      id: "esc",
      aria: t("terminal.keys.escape"),
      title: t("terminal.keys.escape"),
      text: "esc",
      run: () => rawInput(KEYSEQ.esc),
    },
    {
      id: "tab",
      aria: t("terminal.keys.tab"),
      title: t("terminal.keys.tab"),
      icon: <ArrowRightToLine size={16} />,
      run: () => rawInput(KEYSEQ.tab),
    },
    {
      id: "attach",
      aria: t("terminal.keys.attach"),
      title: t("terminal.keys.attachHint"),
      icon: <Paperclip size={16} />,
      run: () => fileRef.current?.click(),
    },
    ...(history.length > 0
      ? [
          {
            id: "history",
            aria: t("terminal.keys.history"),
            title: t("terminal.keys.historyHint", { count: history.length }),
            icon: <History size={16} />,
            run: () => {
              // The chip may be inline or inside KeyBar's "…" overflow menu — either way the
              // trigger is whatever holds focus, and focus returns there on close.
              historyBtnRef.current = modalTrigger();
              setHistory(readSent()); // another tab may have sent since we last looked
              setHistoryOpen(true);
            },
          },
        ]
      : []),
    {
      id: "templates",
      aria: t("terminal.keys.templates"),
      title: t("terminal.keys.templatesHint"),
      icon: <BookMarked size={16} />,
      run: () => {
        templatesBtnRef.current = modalTrigger();
        setTemplatesOpen({});
      },
    },
    ...(onSaveAsTemplate && (text.trim() || attachments.length > 0)
      ? [
          {
            id: "save-template",
            aria: t("terminal.keys.saveTemplate"),
            title: sessionId
              ? t("terminal.keys.saveTemplateHint")
              : t("terminal.keys.saveTemplateLater"),
            icon: <Bookmark size={16} />,
            run: () => saveDraftAsTemplate({ body: text, images: attachments }),
          },
        ]
      : []),
    ...(open
      ? [
          {
            id: "close",
            aria: t("terminal.keys.collapse"),
            title: t("terminal.keys.collapseHint"),
            icon: <X size={16} />,
            run: () => setOpen(false),
          },
        ]
      : []),
  ];

  return (
    <div className={styles.compose}>
      {open && (
        <div className={styles.fields}>
          {attachments.length > 0 && (
            <div className={styles.pills}>
              {attachments.map((a, i) => (
                <span key={a.path} className={styles.pill} title={a.path}>
                  <span className={styles.pn}>{a.name}</span>
                  <button
                    type="button"
                    aria-label={t("terminal.compose.removeAttachment")}
                    onClick={() => {
                      dirtyRef.current = true; // #477: removing a pill edits the draft
                      setAttachments((prev) => prev.filter((_, j) => j !== i));
                    }}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={taRef}
            className={styles.textarea}
            rows={2}
            value={text}
            placeholder={t("terminal.compose.placeholder")}
            onChange={(e) => {
              dirtyRef.current = true; // #477: user edit → eligible for draft auto-save
              setText(e.target.value);
              grow();
            }}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
        </div>
      )}

      <div className={styles.row}>
        <KeyBar actions={keyActions} />
        <span className={styles.spacer}>{said(t, note)}</span>
        {open && speechSupported && (
          <button
            type="button"
            ref={micBtnRef}
            className={
              listening
                ? `${styles.mic} ${styles.micOn}`
                : finalizing
                  ? `${styles.mic} ${styles.micFinalizing}`
                  : styles.mic
            }
            // The accessible name still leads with "…voice input" so it reads as the same control it
            // has always been, with the gesture spelled out after (#738).
            aria-label={
              listening
                ? t("terminal.compose.micStop")
                : finalizing
                  ? t("terminal.compose.micFinishing")
                  : t("terminal.compose.micStart")
            }
            aria-pressed={listening}
            aria-disabled={finalizing}
            title={
              listening
                ? t("terminal.compose.micStopHint")
                : finalizing
                  ? t("terminal.compose.micFinishingHint")
                  : t("terminal.compose.micStartHint")
            }
            {...dict.micHandlers}
          >
            <Mic size={16} />
            <span className={styles.micLabel}>{t("terminal.compose.talk")}</span>
          </button>
        )}
        {open ? (
          <button
            type="button"
            className={`${styles.send} shine`}
            title={t("terminal.compose.sendHint")}
            onClick={send}
          >
            <Send size={15} />
            {t("terminal.compose.send")}
          </button>
        ) : (
          // Collapsed (desktop default): the only inline control is "compose" (open). Collapse lives
          // in the key group once open.
          <button
            type="button"
            className={styles.toggle}
            aria-label={t("terminal.compose.open")}
            title={t("terminal.compose.openHint")}
            onClick={() => setOpen(true)}
          >
            <Pencil size={16} />
          </button>
        )}
      </div>

      <input
        ref={fileRef}
        type="file"
        hidden
        multiple
        onChange={(e) => void pickFiles(e.target.files)}
      />

      {historyOpen && (
        <SentMessagesModal
          entries={history}
          currentSession={sessionId}
          onRestore={restoreSent}
          onSaveAsTemplate={
            onSaveAsTemplate && sessionId
              ? (e) => {
                  setHistoryOpen(false);
                  saveDraftAsTemplate({
                    body: e.text,
                    images: e.attachments.map((p) => ({ name: uploadStoredName(p), path: p })),
                  });
                }
              : undefined
          }
          onClose={() => setHistoryOpen(false)}
          returnFocusTo={historyBtnRef.current}
        />
      )}
      {templatesOpen && (
        <TemplatePickerModal
          preselect={templatesOpen.preselect}
          onInsert={insertTemplate}
          onSend={(t, values) => void sendTemplate(t, values)}
          sessionId={sessionId}
          onServerSent={(_t, result) => recordServerSent(result)}
          onClose={() => setTemplatesOpen(null)}
          onOpenGallery={onOpenGallery ? openGallery : undefined}
          returnFocusTo={templatesBtnRef.current}
        />
      )}
    </div>
  );
});
