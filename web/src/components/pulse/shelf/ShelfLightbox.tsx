/** The shelf's lightbox (#1740, board 3): one item in the viewer it needs, its provenance, and the
 *  ONLY place a verdict is set (design decision 5) — so the note always travels with it.
 *
 *  A modal (`useModalDrawer`): portalled outside `#root`, which goes inert; focus moves in on open,
 *  Tab stays inside, and Escape, the scrim and Close all return focus to the tile that opened it.
 *  On a phone it is a full-height sheet with the verdict and previous/next docked at the bottom. */
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  SquarePen,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { useBrand } from "../../../app/brand";
import { said, type Said } from "../../../lib/i18n/said";
import { useT } from "../../../lib/i18n/useT";
import type { ShelfItem, ShelfVerdict } from "../../../types/shelf";
import action from "../../ui/actionButton.module.css";
import { useModalDrawer } from "../useModalDrawer";
import {
  ShelfDownload,
  ShelfGoneStage,
  ShelfMediaStage,
  ShelfTextDocument,
} from "./ShelfMedia";
import { ShelfCodeStage } from "./ShelfCode";
import { DiffStat, SourceTag, StateWord } from "./ShelfTile";
import {
  KIND_LABEL,
  extOf,
  fmtBytes,
  fmtClock,
  isChanged,
  isGone,
  isInlineMedia,
  isTextDocument,
  shortSha,
} from "./shelfLogic";
import styles from "./shelf.module.css";

/** The ≤800px sheet layout, as a fact the markup follows: the docked verdict and the head's
 *  previous / next are RENDERED for one layout only, never just hidden, so the focus trap never
 *  wraps onto a control that cannot take focus. */
const PHONE = "(max-width: 800px)";
const hasMedia = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function";
function subscribePhone(cb: () => void) {
  if (!hasMedia()) return () => {};
  const mq = window.matchMedia(PHONE);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}
function usePhone(): boolean {
  return useSyncExternalStore(
    subscribePhone,
    () => hasMedia() && window.matchMedia(PHONE).matches,
    () => false,
  );
}

/** Only an http(s) URL becomes a link. The server refuses anything else at delivery; this is the
 *  second line, so a manifest that bypassed it still renders text, never a `javascript:` href. */
const safeHref = (url: string | undefined): string | null =>
  url && /^https?:\/\//i.test(url) ? url : null;

export type VerdictResult =
  | { ok: true; item: ShelfItem }
  | { ok: false; message: Said };

export function ShelfLightbox({
  missionId,
  items,
  index,
  sessionLabel,
  onIndex,
  onClose,
  onVerdict,
  triggerRef,
}: {
  missionId: string;
  /** The items in the order the shelf shows them (filters applied): previous / next walk this. */
  items: ShelfItem[];
  index: number;
  sessionLabel: (key: string | null) => string;
  onIndex: (i: number) => void;
  onClose: () => void;
  /** Record a verdict and note for `base` (the item as this lightbox shows it). */
  onVerdict: (
    base: ShelfItem,
    verdict: ShelfVerdict,
    note: string,
  ) => Promise<VerdictResult>;
  triggerRef: RefObject<HTMLElement | null>;
}) {
  const t = useT();
  const brand = useBrand();
  const item = items[index];
  const phone = usePhone();
  const panel = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const noteId = useId();
  useModalDrawer({
    active: true,
    panelRef: panel,
    initialFocusRef: closeBtn,
    triggerRef,
    onClose,
  });

  const [note, setNote] = useState(item?.note ?? "");
  /** What is being saved: a verdict (its buttons wait) or only a note (on blur; the buttons stay
   *  live). A verdict pressed while a note save is in flight is QUEUED and sent the moment that
   *  save LANDS, against the shelf it produced — never swallowed by a save in flight (Hermes
   *  7899). When the note save FAILS, the queued verdict is not sent: the status line says the
   *  save failed and the operator presses again (sending it without the note they typed would
   *  record something they did not choose). */
  const [saving, setSaving] = useState<"verdict" | "note" | null>(null);
  const [queued, setQueued] = useState<{
    id: string;
    verdict: ShelfVerdict;
  } | null>(null);
  /** The item on screen now: an answer for another one never paints its status here. */
  const shownRef = useRef<string | undefined>(item?.id);
  const [status, setStatus] = useState<Said | null>(null);
  const [fit, setFit] = useState(true);
  // A new item starts from its own stored note.
  const [shownId, setShownId] = useState(item?.id);
  if (item && item.id !== shownId) {
    setShownId(item.id);
    setNote(item.note);
    setStatus(null);
    setFit(true);
  }
  useEffect(() => {
    shownRef.current = item?.id;
  }, [item?.id]);

  const go = useCallback(
    (d: number) => {
      if (!items.length) return;
      onIndex((index + d + items.length) % items.length);
    },
    [index, items.length, onIndex],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "TEXTAREA" ||
          el.tagName === "INPUT" ||
          el.isContentEditable)
      )
        return;
      if (el?.closest("video, audio")) return; // the player's own arrow keys seek
      if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "ArrowRight") go(1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [go]);

  /** The note-only save in flight, resolving to the item as it stands once that save landed
   *  (or null when it failed). A verdict pressed meanwhile is CHAINED on it — sent against that
   *  item, for that item, even if the operator has moved to another one or closed the lightbox
   *  by then (independent review of #1904). */
  const noteSave = useRef<Promise<ShelfItem | null> | null>(null);

  const save = useCallback(
    async (
      base: ShelfItem,
      verdict: ShelfVerdict,
      text: string,
      what: "verdict" | "note",
    ): Promise<ShelfItem | null> => {
      setSaving(what);
      setStatus(null);
      const r = await onVerdict(base, verdict, text);
      setSaving(null);
      if (!r.ok && shownRef.current === base.id) setStatus(r.message);
      return r.ok ? r.item : null;
    },
    [onVerdict],
  );

  const saveNote = (base: ShelfItem, verdict: ShelfVerdict, text: string) => {
    // Resolves to the SERVER's item once the note landed: a verdict chained on it is sent
    // against what the store holds, not a copy patched here.
    const p = save(base, verdict, text, "note");
    noteSave.current = p;
    void p.finally(() => {
      if (noteSave.current === p) noteSave.current = null;
    });
  };

  if (!item) return null;

  const pressVerdict = (v: ShelfVerdict) => {
    const pending = noteSave.current;
    if (saving === "note" && pending) {
      const forId = item.id;
      const text = note;
      setQueued({ id: forId, verdict: v });
      void pending.then(async (landed) => {
        setQueued((q) => (q?.id === forId ? null : q));
        if (landed) await save(landed, v, text, "verdict");
      });
    } else void save(item, v, note, "verdict");
  };
  const noteDirty = note.trim() !== item.note;

  const radios = (
    <div
      className={styles.verdictRadios}
      role="radiogroup"
      aria-label={t("missionShelf.lightbox.verdict")}
    >
      {(
        [
          ["good", t("missionShelf.verdict.good"), Check, styles.vGood],
          ["needs_work", t("missionShelf.verdict.needsWork"), SquarePen, styles.vWork],
        ] as const
      ).map(([v, word, Icon, cls]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={
            (queued?.id === item.id ? queued.verdict : item.verdict) === v
          }
          className={`${styles.vBtn} ${cls}`}
          disabled={saving === "verdict"}
          onClick={() => pressVerdict(v)}
          data-verdict-btn={v}
        >
          <Icon size={16} aria-hidden="true" />
          {word}
        </button>
      ))}
    </div>
  );
  // The phone dock: previous / next sit BESIDE the radio group, never inside it.
  const verdictButtons = (dock: boolean) =>
    dock ? (
      <div className={styles.verdict}>
        <button
          type="button"
          className={`${action.icon} ${action.ghost}`}
          aria-label={t("missionShelf.lightbox.previous")}
          onClick={() => go(-1)}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        {radios}
        <button
          type="button"
          className={`${action.icon} ${action.ghost}`}
          aria-label={t("missionShelf.lightbox.next")}
          onClick={() => go(1)}
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    ) : (
      radios
    );

  const ext = (extOf(item.name) || "").toUpperCase();
  const viewerTag =
    item.kind === "code" && item.meta
      ? [
          t("missionShelf.lightbox.codeChange"),
          item.meta.repo_name,
          item.meta.branch,
          item.meta.head?.slice(0, 7),
        ]
          .filter(Boolean)
          .join(" // ")
      : [
          t("missionShelf.lightbox.viewer"),
          KIND_LABEL[item.kind],
          [ext, item.size !== null ? fmtBytes(item.size) : ""]
            .filter(Boolean)
            .join(" · "),
        ]
          .filter(Boolean)
          .join(" // ");

  let viewer: ReactNode;
  let checker = false;
  if (item.kind === "code") {
    viewer = <ShelfCodeStage key={item.id} missionId={missionId} item={item} />;
  } else if (item.ref_type === "path" && isGone(item)) {
    viewer = <ShelfGoneStage item={item} />;
  } else if (isInlineMedia(item)) {
    checker = item.kind === "image";
    viewer = (
      <ShelfMediaStage key={item.id} missionId={missionId} item={item} />
    );
  } else if (isTextDocument(item)) {
    viewer = (
      <ShelfTextDocument key={item.id} missionId={missionId} item={item} />
    );
  } else if (item.ref_type === "path") {
    viewer = (
      <div className={styles.stageMsg} data-shelf-download-only="">
        <span>
          {ext
            ? t("missionShelf.lightbox.downloadOnly", { ext })
            : t("missionShelf.lightbox.downloadOnlyFile")}
        </span>
        <ShelfDownload missionId={missionId} item={item} />
      </div>
    );
  } else if (item.ref_type === "url" && safeHref(item.url)) {
    viewer = (
      <div className={styles.stageMsg}>
        <a
          className={styles.linkOut}
          href={safeHref(item.url)!}
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
          data-shelf-link=""
        >
          {item.host}
          {item.url_path}
          <ExternalLink size={14} aria-hidden="true" />
        </a>
        <span>{t("missionShelf.lightbox.linkNote", { product: brand.name })}</span>
      </div>
    );
  } else {
    viewer = (
      <pre className={styles.textDoc} data-shelf-text-item="" tabIndex={0}>
        {item.text}
      </pre>
    );
  }

  const rows: [string, ReactNode][] = [
    [
      t("missionShelf.lightbox.row.source"),
      item.source === "delivered"
        ? t("missionShelf.lightbox.sourceDelivered", { time: fmtClock(item.created_at) })
        : t("missionShelf.lightbox.sourceFound", { time: fmtClock(item.created_at) }),
    ],
    [t("missionShelf.lightbox.row.session"), sessionLabel(item.session_key)],
  ];
  const m = item.kind === "code" ? item.meta : null;
  if (m) {
    rows.push([t("missionShelf.lightbox.row.repo"), m.repo_name]);
    if (m.branch) rows.push([t("missionShelf.lightbox.row.branch"), m.branch]);
    rows.push([
      t("missionShelf.lightbox.row.commits", { count: m.commits.length }),
      m.commits.length
        ? m.commits.length === 1
          ? `${m.commits[0].sha.slice(0, 7)} · ${m.commits[0].subject}`
          : t("missionShelf.lightbox.commitsMany", {
              n: `${m.commits.length}${m.commits_more ? "+" : ""}`,
              sha: m.commits[m.commits.length - 1].sha.slice(0, 7),
            })
        : t("missionShelf.lightbox.noCommits"),
    ]);
    rows.push([
      t("missionShelf.lightbox.row.changes"),
      <DiffStat
        key="ds"
        add={m.add}
        del={m.del}
        files={m.files.length + (m.files_more || 0)}
      />,
    ]);
    if (m.pr && safeHref(m.pr.url)) {
      rows.push([
        t("missionShelf.lightbox.row.pr"),
        <a
          key="pr"
          href={safeHref(m.pr.url)!}
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
        >
          {t("missionShelf.lightbox.prLine", {
            number: String(m.pr.number),
            state: m.pr.merged ? t("missionShelf.lightbox.prMerged") : m.pr.state,
          })}
        </a>,
      ]);
    }
    if (m.late)
      rows.push([t("missionShelf.lightbox.row.note"), t("missionShelf.lightbox.lateNote")]);
  }
  if ((item.sessions?.length ?? 0) > 1) {
    rows.push([
      t("missionShelf.lightbox.row.touchedBy"),
      t("missionShelf.lightbox.touchedBy", {
        n: String(item.sessions!.length),
        list: item.sessions!.map((k) => sessionLabel(k)).join("; "),
      }),
    ]);
  }
  if (item.ref_type === "path") {
    rows.push([t("missionShelf.lightbox.row.file"), item.path ?? item.name ?? ""]);
    rows.push([
      t("missionShelf.lightbox.row.check"),
      item.file?.state === "changed" ? (
        <span className="nj-stamp is-warn" data-shelf-check="changed">
          {t("missionShelf.changedSinceDelivered")}
        </span>
      ) : item.file?.state === "missing" ? (
        <StateWord word={t("missionShelf.state.missing")} led="idle" tone="idle" />
      ) : item.file?.state === "inaccessible" ? (
        <StateWord word={t("missionShelf.state.inaccessible")} led="idle" tone="idle" />
      ) : (
        <StateWord word={t("missionShelf.lightbox.matches")} led="up" tone="ok" />
      ),
    ]);
    rows.push([
      t("missionShelf.lightbox.row.delivered"),
      `sha256 ${shortSha(item.sha256)} · ${fmtClock(item.created_at)}`,
    ]);
    if (isChanged(item)) {
      rows.push([
        t("missionShelf.lightbox.row.onDisk"),
        t("missionShelf.lightbox.onDisk", {
          sha: item.file?.disk_sha256
            ? shortSha(item.file.disk_sha256)
            : t("missionShelf.lightbox.notHashed"),
          time: fmtClock(item.file?.disk_mtime),
        }),
      ]);
    }
  } else if (item.ref_type === "url") {
    rows.push([t("missionShelf.lightbox.row.link"), item.url ?? ""]);
  }

  const savedLine = status ? (
    <div
      className={`${styles.saved} ${styles.isErr}`}
      role="alert"
      data-shelf-verdict-error=""
    >
      {said(t, status)}
    </div>
  ) : saving ? (
    <div className={styles.saved}>{t("missionShelf.lightbox.saving")}</div>
  ) : item.verdict ? (
    <div className={styles.saved} data-shelf-saved="">
      <span className="hud-led up" aria-hidden="true" />
      {noteDirty
        ? t("missionShelf.lightbox.savedNoteDirty", { time: fmtClock(item.verdict_at) })
        : t("missionShelf.lightbox.saved", { time: fmtClock(item.verdict_at) })}
    </div>
  ) : (
    <div className={styles.saved}>
      {noteDirty ? t("missionShelf.lightbox.pickVerdict") : t("missionShelf.lightbox.notReviewed")}
    </div>
  );

  return createPortal(
    <>
      <div className={styles.scrim} aria-hidden="true" />
      <div
        ref={panel}
        className={`${styles.lb} nj-frame`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-shelf-lightbox={item.id}
      >
        <div className={styles.lbHead}>
          <div className={styles.lbTitle}>
            <span className={`hud-tag ${styles.lbTag}`}>
              {KIND_LABEL[item.kind]} // <SourceTag item={item} />
            </span>
            <h2 id={titleId}>{item.title}</h2>
          </div>
          <span className={styles.pos}>
            {index + 1} / {items.length}
          </span>
          <div className={styles.nav}>
            {phone ? null : (
              <>
                <button
                  type="button"
                  className={`${action.icon} ${action.ghost}`}
                  aria-label={t("missionShelf.lightbox.previous")}
                  onClick={() => go(-1)}
                >
                  <ChevronLeft size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`${action.icon} ${action.ghost}`}
                  aria-label={t("missionShelf.lightbox.next")}
                  onClick={() => go(1)}
                >
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              </>
            )}
            <button
              ref={closeBtn}
              type="button"
              className={`${action.icon} ${action.ghost}`}
              aria-label={t("missionShelf.lightbox.close")}
              onClick={onClose}
              data-shelf-close=""
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className={styles.lbBody}>
          <div className={styles.stage}>
            <div className={styles.strip}>
              <span className="hud-tag">{viewerTag}</span>
              <div className={styles.stageBtns}>
                {checker ? (
                  <>
                    <button
                      type="button"
                      className={`${action.ghost} ${action.compact}`}
                      aria-pressed={fit}
                      onClick={() => setFit(true)}
                    >
                      {t("missionShelf.lightbox.fit")}
                    </button>
                    <button
                      type="button"
                      className={`${action.ghost} ${action.compact}`}
                      aria-pressed={!fit}
                      onClick={() => setFit(false)}
                    >
                      1:1
                    </button>
                  </>
                ) : null}
                {item.ref_type === "path" &&
                !isGone(item) &&
                (isInlineMedia(item) || isTextDocument(item)) ? (
                  <ShelfDownload missionId={missionId} item={item} />
                ) : null}
              </div>
            </div>
            <div
              className={`${styles.canvas} ${checker ? styles.checker : ""} ${checker && !fit ? styles.actual : ""}`}
              data-shelf-stage={item.kind}
            >
              {viewer}
            </div>
          </div>
          <div className={styles.side}>
            <section>
              <p className={styles.lbl}>
                {item.why ? t("missionShelf.lightbox.whyAgent") : t("missionShelf.lightbox.why")}
              </p>
              {item.why ? (
                <p className={styles.why}>{item.why}</p>
              ) : (
                <p className={styles.hint}>
                  {item.source === "found"
                    ? t("missionShelf.lightbox.whyFound")
                    : t("missionShelf.lightbox.whyNone")}
                </p>
              )}
            </section>
            <section>
              <dl className={styles.dl}>
                {rows.map(([k, v]) => (
                  <div key={k} className={styles.dlRow}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </section>
            {m?.pr && safeHref(m.pr.url) ? (
              <section>
                <div className={styles.rowBtns}>
                  <a
                    className={`${action.ghost} ${action.compact}`}
                    href={safeHref(m.pr.url)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerPolicy="no-referrer"
                    data-shelf-pr=""
                  >
                    <ExternalLink size={14} aria-hidden="true" />{" "}
                    {t("missionShelf.lightbox.openPr", { number: String(m.pr.number) })}
                  </a>
                </div>
              </section>
            ) : null}
            {item.ref_type === "url" && safeHref(item.url) ? (
              <section>
                <div className={styles.rowBtns}>
                  <a
                    className={`${action.ghost} ${action.compact}`}
                    href={safeHref(item.url)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerPolicy="no-referrer"
                  >
                    <ExternalLink size={14} aria-hidden="true" />{" "}
                    {t("missionShelf.lightbox.openLink")}
                  </a>
                </div>
              </section>
            ) : null}
            {phone ? null : (
              <section>
                <p className={styles.lbl}>{t("missionShelf.lightbox.yourVerdict")}</p>
                {verdictButtons(false)}
              </section>
            )}
            <section>
              <label className="nj-label" htmlFor={noteId}>
                {t("missionShelf.lightbox.noteLabel")}
              </label>
              <textarea
                id={noteId}
                className="nj-field"
                value={note}
                maxLength={2000}
                placeholder={t("missionShelf.lightbox.notePlaceholder")}
                onChange={(e) => setNote(e.target.value)}
                onBlur={() => {
                  if (item.verdict && noteDirty && !saving)
                    saveNote(item, item.verdict, note);
                }}
                data-shelf-note=""
              />
              {savedLine}
              <p className={styles.hint}>
                {t("missionShelf.lightbox.verdictHint")}
              </p>
            </section>
          </div>
        </div>
        {phone ? (
          <div className={styles.dock}>{verdictButtons(true)}</div>
        ) : null}
      </div>
    </>,
    document.body,
  );
}
