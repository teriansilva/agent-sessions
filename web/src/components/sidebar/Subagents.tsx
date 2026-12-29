/** Subagent sessions in the sidebar (#2325, `docs/invariants/session-lineage.md`).
 *
 *  The list carries MAIN sessions only. A main session with subagents gets a disclosure chip
 *  (count + rolled-up LED); opening it loads one level of children lazily, paged. A main session
 *  whose subagents need the operator opens by itself and pins those first (the attention route
 *  lists every one, any depth, with its breadcrumb) — in `hidden` mode too, where they are the
 *  only subagent rows shown. Rows are rendered by the list's own `renderRow`, so a subagent row
 *  has the same link, status dot and ⋯ menu as any other. */
import { Fragment, useState, type ReactNode } from "react";
import { useT } from "../../lib/i18n/useT";
import type { Session, SessionRollup, SessionsPage } from "../../types/api";
import { Led } from "../hud/Meters";
import type { SubagentMode } from "./subagentMode";
import styles from "./Subagents.module.css";
import { useLineagePages } from "./useLineagePages";

/** Filtered-out main sessions the attention strip opens per step (each one reads its rows). */
export const OUTSIDE_PAGE = 20;

export type RenderRow = (s: Session, depth: number, crumb?: string) => ReactNode;

const ROLLUP_TONE: Record<SessionRollup, "att" | "up" | "draft" | "idle"> = {
  attention: "att",
  working: "up",
  draft: "draft",
  idle: "idle",
};

/** Each rolled-up state's words. */
const ROLLUP_WORD: Record<SessionRollup, (t: ReturnType<typeof useT>) => string> = {
  attention: (t) => t("sidebar.subagents.rollup.attention"),
  working: (t) => t("sidebar.subagents.rollup.working"),
  draft: (t) => t("sidebar.subagents.rollup.draft"),
  idle: (t) => t("sidebar.subagents.rollup.idle"),
};

/** The disclosure chip on a main session row: `▸ N` + the rolled-up LED. A real button in
 *  `nested` mode; in `hidden` mode a count only (the attention rows still show by themselves). */
export function SubagentChip({
  s,
  open,
  mode,
  onToggle,
}: {
  s: Session;
  open: boolean;
  mode: SubagentMode;
  onToggle: () => void;
}) {
  const t = useT();
  const n = s.child_count ?? 0;
  if (n <= 0) return null;
  const roll = s.rollup ?? "idle";
  const state = s.attention_count
    ? t("sidebar.subagents.chip.needYou", {
        count: s.attention_count,
        n: String(s.attention_count),
      })
    : ROLLUP_WORD[roll](t);
  const label = t("sidebar.subagents.chip.label", { count: n, n: String(n), state });
  const led = <Led tone={ROLLUP_TONE[roll]} className={styles.chipLed} />;
  if (mode === "hidden") {
    return (
      <span className={styles.chip} aria-label={t("sidebar.subagents.chip.hidden", { label })} role="img" data-testid="subagent-count">
        {n}
        {led}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`${styles.chip} ${open ? styles.chipOpen : ""}`}
      aria-expanded={open}
      aria-label={
        open
          ? t("sidebar.subagents.chip.hide", { label })
          : t("sidebar.subagents.chip.show", { label })
      }
      title={label}
      onClick={onToggle}
      data-testid="subagent-toggle"
    >
      <span className={styles.caret} aria-hidden="true">
        {open ? "▾" : "▸"}
      </span>
      {n}
      {led}
    </button>
  );
}

function crumbOf(s: Session, mainId: string, untitled: string): string | undefined {
  const path = (s.path ?? []).filter((p) => p.id !== mainId);
  if (!path.length) return undefined;
  return `↳ ${path.map((p) => p.title || untitled).join(" › ")}`;
}

/** The subagent rows under one main session (or under a subagent that has its own). */
export function SubagentRows({
  main,
  open,
  mode,
  archived,
  depth,
  renderRow,
}: {
  main: Session;
  open: boolean;
  mode: SubagentMode;
  archived: boolean;
  depth: number;
  renderRow: RenderRow;
}) {
  const t = useT();
  const untitled = t("sidebar.subagents.untitled");
  const wantAttention = (main.attention_count ?? 0) > 0 && (open || mode === "hidden");
  const wantChildren = open && mode === "nested";
  const version = `${main.child_count ?? 0}:${main.attention_count ?? 0}:${main.rollup ?? ""}`;
  const att = useLineagePages(main.id, "attention", wantAttention, archived, version);
  const kids = useLineagePages(main.id, "children", wantChildren, archived, version);
  if (!wantAttention && !wantChildren) return null;
  const pinned = new Set(att.items.map((s) => s.id));
  const rest = kids.items.filter((s) => !pinned.has(s.id));
  const nothing =
    !att.loading && !kids.loading && !att.error && !kids.error && !att.items.length && !rest.length;
  return (
    <li className={styles.group} data-depth={Math.min(depth, 2)}>
      <ul
        className={styles.list}
        aria-label={t("sidebar.subagents.groupLabel", { title: main.title || untitled })}
        data-testid="subagent-group"
      >
        {att.items.map((s) => (
          <Fragment key={`a:${s.id}`}>{renderRow(s, depth, crumbOf(s, main.id, untitled))}</Fragment>
        ))}
        {att.next != null && (
          <li className={styles.note}>
            <button type="button" className={styles.moreBtn} onClick={att.more} disabled={att.loading}>
              {t("sidebar.subagents.moreNeedYou", { n: String(att.total - att.items.length) })}
            </button>
          </li>
        )}
        {wantChildren &&
          rest.map((s) => <Fragment key={`c:${s.id}`}>{renderRow(s, depth)}</Fragment>)}
        {wantChildren && kids.next != null && (
          <li className={styles.note}>
            <button type="button" className={styles.moreBtn} onClick={kids.more} disabled={kids.loading}>
              {t("sidebar.subagents.moreSubagents", { n: String(kids.total - kids.items.length) })}
            </button>
          </li>
        )}
        {(att.loading || kids.loading) && !att.items.length && !kids.items.length && (
          <li className={styles.note} role="status">
            {t("sidebar.subagents.loading")}
          </li>
        )}
        {(att.error || kids.error) && (
          <li className={styles.note} role="alert">
            {t("sidebar.subagents.loadFailed")}{" "}
            <button
              type="button"
              className={styles.retryBtn}
              onClick={() => {
                if (att.error) att.retry();
                if (kids.error) kids.retry();
              }}
            >
              {t("sidebar.subagents.retry")}
            </button>
          </li>
        )}
        {nothing && (
          <li className={styles.note} data-testid="subagent-empty">
            {t("sidebar.subagents.empty")}
          </li>
        )}
      </ul>
    </li>
  );
}

/** "N sessions need you outside this filter" (#2325, attention guarantee 3). A subagent never
 *  matches a filter; when its main session is filtered out, this strip says so and lists them on
 *  demand, opening each straight from the list. */
export function AttentionOutside({
  data,
  archived,
  renderRow,
}: {
  data: SessionsPage["attention_outside"] | null;
  archived: boolean;
  renderRow: RenderRow;
}) {
  const t = useT();
  const [show, setShow] = useState(false);
  const [shown, setShown] = useState(OUTSIDE_PAGE);
  if (!data || data.count <= 0) return null;
  const rest = data.mains.length - shown;
  return (
    <div className={styles.outside} data-testid="attention-outside">
      <button
        type="button"
        className={styles.outsideBtn}
        aria-expanded={show}
        onClick={() => setShow((v) => !v)}
      >
        <Led tone="att" />
        <span className={styles.outsideText}>
          {t("sidebar.subagents.outside", { count: data.count, n: String(data.count) })}
        </span>
        <span className={styles.outsideAction}>{show ? t("sidebar.subagents.outsideHide") : t("sidebar.subagents.outsideShow")}</span>
      </button>
      {show && (
        <ul className={styles.list} aria-label={t("sidebar.subagents.outsideLabel")}>
          {data.mains.slice(0, shown).map((m) => (
            <OutsideMain key={m.id} main={m} archived={archived} renderRow={renderRow} />
          ))}
          {rest > 0 && (
            <li className={styles.note}>
              <button
                type="button"
                className={styles.moreBtn}
                onClick={() => setShown((n) => n + OUTSIDE_PAGE)}
              >
                {t("sidebar.subagents.outsideMore", { count: rest, n: String(rest) })}
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

function OutsideMain({
  main,
  archived,
  renderRow,
}: {
  main: { id: string; title: string; attention_count: number };
  archived: boolean;
  renderRow: RenderRow;
}) {
  const t = useT();
  const untitled = t("sidebar.subagents.untitled");
  const att = useLineagePages(main.id, "attention", true, archived, String(main.attention_count));
  return (
    <>
      {att.items.map((s) => (
        <Fragment key={s.id}>
          {renderRow(s, 1, `↳ ${[main.title || untitled, ...crumbParts(s, main.id, untitled)].join(" › ")}`)}
        </Fragment>
      ))}
      {att.next != null && (
        <li className={styles.note}>
          <button type="button" className={styles.moreBtn} onClick={att.more} disabled={att.loading}>
            {t("sidebar.subagents.moreNeedYou", { n: String(att.total - att.items.length) })}
          </button>
        </li>
      )}
      {att.loading && !att.items.length && (
        <li className={styles.note} role="status">
          {t("sidebar.subagents.outsideLoading")}
        </li>
      )}
      {att.error && (
        <li className={styles.note} role="alert">
          {t("sidebar.subagents.outsideLoadFailed")}{" "}
          <button type="button" className={styles.retryBtn} onClick={att.retry}>
            {t("sidebar.subagents.retry")}
          </button>
        </li>
      )}
    </>
  );
}

function crumbParts(s: Session, mainId: string, untitled: string): string[] {
  return (s.path ?? []).filter((p) => p.id !== mainId).map((p) => p.title || untitled);
}
