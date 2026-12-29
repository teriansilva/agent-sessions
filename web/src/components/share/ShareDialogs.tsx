/** Export… / Import… for the Library sections (#1714: skills and playbooks P1, specialists P2,
 *  prompt templates and variables P3; project memory P4; boards in the issue).
 *
 *  Export: pick items; whatever a chosen item needs is shown as included and can't be unticked on
 *  its own; the server writes one `.battlelab` file. Import: choose a file → the server verifies
 *  it and answers a preview (renames, refusals, every file's text) → the operator confirms a
 *  subset → one result per item. Nothing changes before the confirm, and nothing imported is
 *  activated, deployed, launched or made a default. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  Check,
  ChevronRight,
  Download,
  FileText,
  Lock,
  RefreshCw,
  Upload,
  X,
} from "lucide-react";
import { useBrand } from "../../app/brand";
import { api, ApiError } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { t as tr } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { countsText } from "../missionPlans/planRules";
import {
  MEMORY_PATH,
  missionPlanPath,
  playbookPath,
  SKILLS_PATH,
  specialistPath,
  TEMPLATES_PATH,
} from "../../lib/routes";
import type {
  ShareCatalog,
  ShareChoice,
  ShareKind,
  SharePreview,
  SharePreviewItem,
  ShareResult,
  ShareResultItem,
} from "../../types/share";
import { ShareNotes, ShareNotesOutcome } from "./ShareNotes";
import buttons from "../ui/actionButton.module.css";
import hud from "../HudDialog.module.css";
import {
  asCatalog,
  asPreview,
  closure,
  initialSelection,
  keyOf,
  MAX_BUNDLE_BYTES,
  previewStates,
  sizeText,
} from "./shareRules";
import { sharedImportMemory, unshown, variableLink, type ImportMemory } from "./shareRules";
import { choiceProblem, NO_CHOICE } from "./shareRules";
import { CONTAINERS, isContainer, leftOutSaid, memoryCountsText, notesRule, type NotesInto } from "./shareRules";
import { SettleFields } from "./SettleFields";
import { eligibleFor, useEngineRoster } from "../../app/engineRoster";
import styles from "./share.module.css";

/** A kind's badge and group heading, read at use so they follow the language shown. */
const KIND_LABEL: Record<string, () => string> = {
  skill: () => tr("shareBundle.kind.skill"),
  playbook: () => tr("shareBundle.kind.playbook"),
  specialist: () => tr("shareBundle.kind.specialist"),
  template: () => tr("shareBundle.kind.template"),
  variable: () => tr("shareBundle.kind.variable"),
  memory: () => tr("shareBundle.kind.memory"),
  notebook: () => tr("shareBundle.kind.notebook"),
  "mission-plan": () => tr("shareBundle.kind.missionPlan"),
};
const GROUP_LABEL: Record<string, () => string> = {
  skill: () => tr("shareBundle.group.skill"),
  playbook: () => tr("shareBundle.group.playbook"),
  specialist: () => tr("shareBundle.group.specialist"),
  template: () => tr("shareBundle.group.template"),
  variable: () => tr("shareBundle.group.variable"),
  memory: () => tr("shareBundle.group.memory"),
  notebook: () => tr("shareBundle.group.notebook"),
  "mission-plan": () => tr("shareBundle.group.missionPlan"),
};
/** The picker's group order for each Library section: its own kind first, then what it needs. */
const ORDER: Record<string, string[]> = {
  skill: ["skill", "playbook", "specialist", "template", "variable"],
  playbook: ["playbook", "skill", "specialist", "template", "variable"],
  specialist: ["specialist", "skill", "playbook", "template", "variable"],
  template: ["template", "variable", "skill", "playbook", "specialist"],
  variable: ["variable", "template", "skill", "playbook", "specialist"],
  // #1714 P4: a project's notes, its specialists' notebooks, and what a notebook brings along.
  memory: ["memory", "notebook", "specialist", "skill"],
  // #1924: a mission plan carries its procedures as snapshots; it needs nothing else in the file.
  "mission-plan": ["mission-plan"],
};
/** A row's kind badge: a variable whose value never travels reads "Secret" (#1714 P3). */
const badge = (kind: string, secret = false) =>
  kind === "variable" && secret ? tr("shareBundle.kind.secret") : KIND_LABEL[kind]?.() ?? kind;
/** "needs 2 skills", "pins 1 skill", "uses 2 variables": what an item depends on, in words. */
function needsText(item: { kind: string; depends_on: string[] }): string {
  const n = item.depends_on.length;
  if (!n) return "";
  const variables = item.depends_on.every((d) => d.startsWith("variable:"));
  if (item.kind === "notebook")
    return ` · ${tr("shareBundle.needs.specialist", { id: item.depends_on[0].slice(item.depends_on[0].indexOf(":") + 1) })}`;
  const values = { count: n, n: String(n) };
  if (item.kind === "specialist")
    return ` · ${variables ? tr("shareBundle.needs.pinsVariables", values) : tr("shareBundle.needs.pinsSkills", values)}`;
  return ` · ${variables ? tr("shareBundle.needs.usesVariables", values) : tr("shareBundle.needs.needsSkills", values)}`;
}

/** "Included — needed by p, q": who brings an included row along. */
function includedText(t: (id: string, values?: Record<string, unknown>) => string, by: string[]): string {
  const names = by
    .map((b) => (b.startsWith("notebook:") ? t("shareBundle.export.itsNotes") : b.slice(b.indexOf(":") + 1)))
    .join(", ");
  return by.every((b) => b.startsWith("specialist:"))
    ? t("shareBundle.export.includedPinned", { by: names })
    : t("shareBundle.export.includedNeeded", { by: names });
}

/** An error this dialog raises itself, kept as a message so it reads in the language shown. */
class KeptError extends Error {
  readonly said: Said;
  constructor(message: Said) {
    super(typeof message === "string" ? message : message.id);
    this.said = message;
  }
}

/** What to show for a failure: the server's own words, else ours (kept, never translated here). */
function errorText(e: unknown): Said {
  if (e instanceof KeptError) return e.said;
  return e instanceof Error && e.message ? e.message : keep("shareBundle.error.generic");
}

/** The shared shell: a native modal <dialog> on THE dialog chrome, a scrolling body and a
 *  footer that stays in view. */
function Shell({
  title,
  testId,
  busy,
  onClose,
  children,
  foot,
}: {
  title: string;
  testId: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
  foot: ReactNode;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const node = dialog.current!;
    const opener = document.activeElement as HTMLElement | null;
    if (typeof node.showModal === "function") node.showModal();
    else node.setAttribute("open", "");
    return () => {
      if (typeof node.close === "function") node.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return createPortal(
    <dialog
      ref={dialog}
      className={`${hud.dialog} ${styles.dialog}`}
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      data-testid={testId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className={hud.head}>
        <h2 id={titleId} className={hud.tag}>
          {title}
        </h2>
        <button className={hud.close} aria-label={t("shareBundle.common.close")} disabled={busy} onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </div>
      <div className={styles.body}>{children}</div>
      <div className={styles.foot}>{foot}</div>
    </dialog>,
    document.body,
  );
}

function Banner({
  tone = "warn",
  icon,
  title,
  children,
}: {
  tone?: "warn" | "down" | "info";
  icon: ReactNode;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div
      className={`${styles.banner} ${tone === "down" ? styles.bannerDown : tone === "info" ? styles.bannerInfo : ""}`}
      role={tone === "down" ? "alert" : undefined}
    >
      {icon}
      <div>
        <strong>{title}</strong>
        {children && <p>{children}</p>}
      </div>
    </div>
  );
}

// ---- export -------------------------------------------------------------------------------------

function ExportDialog({
  kind,
  onClose,
  memory,
  preselect,
}: {
  kind: ShareKind;
  onClose: () => void;
  /** An item key (`kind:id`) to start chosen, when the dialog is opened from that item's card. */
  preselect?: string;
  /** Library → Memory (#1714 P4): the project open on the page; only its memory is offered. */
  memory?: NotesInto;
}) {
  const t = useT();
  const [catalog, setCatalog] = useState<ShareCatalog | null>(null);
  const [error, setError] = useState<Said>("");
  const [loading, setLoading] = useState(true);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Said>("");
  const live = useRef(true);
  useEffect(() => () => void (live.current = false), []);
  const fetchCatalog = useCallback(
    () =>
      Promise.resolve()
        .then(() => api.shareCatalog())
        .then((value) => {
          if (!live.current) return;
          const parsed = asCatalog(value);
          if (!parsed) setError(keep("shareBundle.export.unreadable"));
          setCatalog(parsed);
          // On Library → Memory, the open project's notes start chosen (#1714 P4 board A).
          const own = parsed?.items.find((i) => i.kind === "memory" && i.id === memory?.id && i.exportable);
          if (own) setChosen(new Set([keyOf(own)]));
          const card = parsed?.items.find((i) => keyOf(i) === preselect && i.exportable);
          if (card) setChosen(new Set([keyOf(card)]));
        })
        .catch((e: unknown) => live.current && setError(errorText(e)))
        .finally(() => live.current && setLoading(false)),
    [memory?.id, preselect],
  );
  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog]);
  const load = () => {
    setLoading(true);
    setError("");
    void fetchCatalog();
  };
  // A file carries one project's memory: Library → Memory offers the open project's only, and no
  // other section offers memory at all (its ORDER has no memory groups).
  const items = useMemo(
    () => (catalog?.items ?? []).filter((i) => !CONTAINERS.has(i.kind) || (!!memory && i.project?.id === memory.id)),
    [catalog, memory],
  );
  const hasMemory = items.some((i) => CONTAINERS.has(i.kind));
  const included = useMemo(() => closure(items, chosen), [items, chosen]);
  // On Library → Memory a row of another kind shows only when a chosen notebook brings it along
  // (its specialist, that specialist's skills): the picker is the project's memory, never the
  // whole library (#1714 P4 board A).
  const offered = useCallback(
    (i: (typeof items)[number]) => !memory || CONTAINERS.has(i.kind) || included.has(keyOf(i)),
    [memory, included],
  );
  const needle = filter.trim().toLowerCase();
  const order = ORDER[kind] ?? ORDER.skill;
  const hasSpecialists = items.some((i) => i.kind === "specialist" && offered(i));
  const hasTexts = items.some((i) => (i.kind === "template" || i.kind === "variable") && offered(i));
  const hasPlans = items.some((i) => i.kind === "mission-plan" && offered(i));
  const total = chosen.size + included.size;
  const toggle = (key: string) =>
    setChosen((old) => {
      const next = new Set(old);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const download = async () => {
    setBusy(true);
    setError("");
    try {
      const keys = [...chosen];
      let leftOut: { withheld: number; quarantined: number } | null = null;
      const wanted = keys.map((k) => ({ kind: k.split(":")[0], id: k.slice(k.indexOf(":") + 1) }));
      // Only an export that carries memory asks for what it left out (#1714 P4).
      const blob = wanted.some(isContainer)
        ? await api.shareExport(wanted, (counts) => void (leftOut = counts))
        : await api.shareExport(wanted);
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
      const name = `battlelab-${stamp}.battlelab`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      const left = leftOut ? leftOutSaid(leftOut) : null;
      const values = { name, count: total, n: String(total) };
      if (live.current)
        setDone(left ? keep("shareBundle.export.doneLeftOut", { ...values, leftOut: left }) : keep("shareBundle.export.done", values));
    } catch (e) {
      if (live.current) setError(errorText(e));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  return (
    <Shell
      title={t("shareBundle.export.title")}
      testId="share-export"
      busy={busy}
      onClose={onClose}
      foot={
        <>
          <p className={styles.sum} data-testid="share-export-summary">
            {rich(
              t(
                "shareBundle.export.summary",
                protect({ count: total, n: String(total), chosen: String(chosen.size), included: String(included.size) }),
              ),
              [(s) => <b>{s}</b>],
            )}
          </p>
          <button className={buttons.ghost} disabled={busy} onClick={onClose}>
            {done ? t("shareBundle.common.close") : t("shareBundle.common.cancel")}
          </button>
          <button className={buttons.primary} disabled={busy || !chosen.size} onClick={() => void download()}>
            <Download size={16} aria-hidden />
            {t("shareBundle.export.download")}
          </button>
        </>
      }
    >
      <p className={styles.prose}>{rich(t("shareBundle.export.intro"), [(s) => <b>{s}</b>])}</p>
      {error && (
        <Banner tone="down" icon={<Ban size={16} aria-hidden />} title={t("shareBundle.export.failed")}>
          {said(t, error)}{" "}
          {!catalog && (
            <button className={buttons.ghost} onClick={load}>
              {t("shareBundle.common.tryAgain")}
            </button>
          )}
        </Banner>
      )}
      {done && (
        <p role="status" className={`${styles.prose} ${styles.ok}`}>
          {said(t, done)}
        </p>
      )}
      {loading && !catalog && <p role="status" className={styles.prose}>{t("shareBundle.export.loading")}</p>}
      {catalog && !items.some(offered) && (
        <div className={styles.drop}>
          <FileText size={28} aria-hidden />
          <b>{t("shareBundle.export.empty")}</b>
          <span>
            {memory
              ? t("shareBundle.export.emptyMemory", { project: memory.name })
              : t("shareBundle.export.emptyLibrary")}
          </span>
        </div>
      )}
      {items.some(offered) && (
        <input
          className={styles.filter}
          type="search"
          aria-label={t("shareBundle.export.filter")}
          placeholder={t("shareBundle.export.filter")}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      {order.map((k) => {
        const rows = items.filter(
          (i) =>
            i.kind === k &&
            offered(i) &&
            (!needle || `${i.title} ${i.id}`.toLowerCase().includes(needle) || included.has(keyOf(i)) || chosen.has(keyOf(i))),
        );
        if (!rows.length) return null;
        const picked = rows.filter((i) => chosen.has(keyOf(i))).length;
        const pulled = rows.filter((i) => included.has(keyOf(i))).length;
        return (
          <section key={k} aria-label={GROUP_LABEL[k]?.()}>
            <h3 className={styles.group}>
              {GROUP_LABEL[k]?.()}{" "}
              <span>
                {pulled
                  ? t("shareBundle.export.groupChosenIncluded", { picked: String(picked), pulled: String(pulled) })
                  : t("shareBundle.export.groupChosen", { picked: String(picked) })}
              </span>
            </h3>
            <ul className={styles.list}>
              {rows.map((i) => {
                const key = keyOf(i);
                const by = included.get(key);
                const isChosen = chosen.has(key);
                const locked = !!by && !isChosen;
                const inputId = `share-x-${key}`;
                return (
                  <li key={key} className={`${styles.row} ${locked ? styles.included : ""}`} data-testid={`share-export-row-${key}`}>
                    <label className={styles.check} htmlFor={inputId}>
                      <input
                        id={inputId}
                        type="checkbox"
                        checked={isChosen || locked}
                        disabled={busy || locked || !i.exportable}
                        aria-label={
                          locked
                            ? t("shareBundle.export.rowIncluded", { kind: badge(i.kind, i.secret), title: i.title })
                            : t("shareBundle.export.row", { kind: badge(i.kind, i.secret), title: i.title })
                        }
                        onChange={() => toggle(key)}
                      />
                    </label>
                    <div className={styles.name}>
                      <span className={styles.title}>
                        <span className={styles.kind}>{badge(i.kind, i.secret)}</span>
                        {i.title}
                      </span>
                      <span className={styles.line}>
                        {locked
                          ? includedText(t, by!)
                          : CONTAINERS.has(i.kind)
                            ? `${i.memory ? memoryCountsText(i.memory) : t("shareBundle.export.cantCount")}${needsText(i)}`
                            : `${i.id}${i.source !== "local" ? ` · ${i.source}` : ""}${needsText(i)}`}
                      </span>
                      {i.exportable && i.note && (
                        <span className={styles.why} data-testid="share-export-note">
                          {i.note}
                        </span>
                      )}
                      {!i.exportable && <span className={`${styles.why} ${styles.down}`}>{i.reason ?? t("shareBundle.export.cantExport")}</span>}
                    </div>
                    <div className={styles.state}>
                      {locked ? (
                        <span className={`${styles.stamp} ${styles.lock}`}>
                          <Lock size={12} aria-hidden />
                          {t("shareBundle.export.included")}
                        </span>
                      ) : isChosen ? <span className={styles.stamp}>{t("shareBundle.export.chosen")}</span> : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      {hasMemory && (
        <Banner icon={<FileText size={16} aria-hidden />} title={t("shareBundle.export.memoryTitle")}>
          {t("shareBundle.export.memoryBody")}
        </Banner>
      )}
      {memory && (
        // The read view as Markdown files, as the bar's Export link was: there whatever the share
        // catalog answers.
        <p className={styles.prose}>
          {rich(t("shareBundle.export.memoryZip", protect({ project: memory.name })), [
            (s) => (
              <a className={styles.open} href={api.memoryExportUrl(memory.id)} download data-testid="share-memory-zip">
                {s}
              </a>
            ),
          ])}
        </p>
      )}
      {hasSpecialists && (
        <Banner icon={<FileText size={16} aria-hidden />} title={t("shareBundle.export.specialistTitle")}>
          {t("shareBundle.export.specialistBody")}
        </Banner>
      )}
      {hasTexts && (
        <Banner icon={<FileText size={16} aria-hidden />} title={t("shareBundle.export.textsTitle")}>
          {t("shareBundle.export.textsBody")}
        </Banner>
      )}
      {hasPlans && (
        <Banner icon={<FileText size={16} aria-hidden />} title={t("shareBundle.export.planTitle")}>
          {t("shareBundle.export.planBody")}
        </Banner>
      )}
      {items.some(offered) && (
        <Banner tone="warn" icon={<AlertTriangle size={16} aria-hidden />} title={t("shareBundle.export.secretsTitle")}>
          {t("shareBundle.export.secretsBody")}
        </Banner>
      )}
    </Shell>
  );
}

// ---- import -------------------------------------------------------------------------------------

type Phase =
  | { at: "pick"; error?: Said; busy?: boolean }
  | { at: "checking" }
  | { at: "preview"; preview: SharePreview; stale?: string; frozen?: "unclear" | "selection" }
  | { at: "confirming"; preview: SharePreview; frozen?: "unclear" | "selection" }
  | { at: "result"; preview: SharePreview; result: ShareResult };

/** Why a preview can't be confirmed any more, by the server's reason; read at use. */
const STALE: Record<string, () => string> = {
  expired: () => tr("shareBundle.stale.expired"),
  changed: () => tr("shareBundle.stale.changed"),
  missing: () => tr("shareBundle.stale.missing"),
  evicted: () => tr("shareBundle.stale.evicted"),
};

/** Who in this file uses skill (or variable) `key` under a new name: "playbooks",
 *  "specialists", "templates", "items" (several), or null — so a rename note names what actually
 *  follows it. */
function usersOf(preview: SharePreview, key: string): string | null {
  const id = key.slice(key.indexOf(":") + 1);
  const kinds = new Set(
    preview.items.filter((o) => o.depends_on.includes(key) && o.uses.some((u) => u.from === id)).map((o) => o.kind),
  );
  if (!kinds.size) return null;
  if (kinds.size > 1) return "items";
  return kinds.has("specialist") ? "specialists" : kinds.has("template") ? "templates" : "playbooks";
}

function linkTo(item: { kind: string; dest: string | null }): string | null {
  if (!item.dest) return null;
  if (item.kind === "skill") return `${SKILLS_PATH}/${encodeURIComponent(item.dest)}`;
  if (item.kind === "playbook") return playbookPath(item.dest);
  if (item.kind === "specialist") return specialistPath(item.dest);
  if (item.kind === "template") return `${TEMPLATES_PATH}/${encodeURIComponent(item.dest)}`;
  if (item.kind === "variable") return variableLink(item.dest);
  if (CONTAINERS.has(item.kind)) return `${MEMORY_PATH}?project=${encodeURIComponent(item.dest)}`;
  if (item.kind === "mission-plan") return missionPlanPath(item.dest);
  return null;
}

function Files({ item }: { item: SharePreviewItem }) {
  const t = useT();
  const rewritten = item.kind === "playbook" && (item.dest !== item.id || item.uses.length > 0);
  const followed = item.kind === "template" && item.uses.length > 0;
  return (
    <details className={styles.files}>
      <summary>
        {t("shareBundle.files.review", { count: item.files.length, n: String(item.files.length) })}
      </summary>
      {rewritten && (
        <span className={styles.why}>
          {t("shareBundle.files.rewritten", {
            changes:
              item.dest !== item.id && item.uses.length
                ? t("shareBundle.files.both", {
                    a: t("shareBundle.files.idBecomes", { dest: item.dest }),
                    b: t("shareBundle.files.skillsBecome", { skills: item.uses.map((u) => u.to).join(", ") }),
                  })
                : item.dest !== item.id
                  ? t("shareBundle.files.idBecomes", { dest: item.dest })
                  : t("shareBundle.files.skillsBecome", { skills: item.uses.map((u) => u.to).join(", ") }),
          })}
        </span>
      )}
      {followed && (
        <span className={styles.why}>
          {t("shareBundle.files.followed", {
            changes: item.uses
              .map((u) => t("shareBundle.files.fieldBecomes", { from: u.from, ref: `{{${u.from}}}`, to: u.to }))
              .join("; "),
          })}
        </span>
      )}
      {item.files.map((f) => (
        <div key={f.path}>
          <span className={styles.fileName}>
            {f.path} · {sizeText(f.size)}
          </span>
          {typeof f.text === "string" ? (
            <pre>{f.text}</pre>
          ) : f.withheld ? (
            <span className={styles.why} data-testid="share-file-withheld">
              {t("shareBundle.files.withheld")}
            </span>
          ) : (
            <span className={styles.why}>
              {f.binary ? t("shareBundle.files.binary") : t("shareBundle.files.tooLarge")}
            </span>
          )}
        </div>
      ))}
    </details>
  );
}

function PreviewRow({
  item,
  state,
  checked,
  disabled,
  onToggle,
  already,
  usedBy = null,
  settle,
  needsChoice = false,
  into,
}: {
  /** A memory container (#1714 P4): where its notes go, in words ("Alpha", "implementer-2's
   *  notebook in Alpha"). */
  into?: string;
  already?: string;
  /** A specialist's agent/model/effort fields (#1714 P2), shown while it is to be imported. */
  settle?: ReactNode;
  /** A specialist to be imported that has no agent it can run on yet. */
  needsChoice?: boolean;
  /** Who in this file uses this skill ("playbooks", "specialists", "items"): they follow its rename. */
  usedBy?: string | null;
  item: SharePreviewItem;
  state: ReturnType<typeof previewStates> extends Map<string, infer S> ? S : never;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const inputId = `share-i-${item.key}`;
  const serverRefused = item.status === "refused";
  const reused = state.state === "reused";
  const secret = !!item.variable && item.variable.kind !== "text";
  const empty = !!item.variable?.arrives_empty && !serverRefused;
  const stamp = reused ? (
    <span className={styles.stamp}>{t("shareBundle.stamp.reused")}</span>
  ) :
    state.state === "refused" ? (
      <span className={`${styles.stamp} ${styles.down}`}>{t("shareBundle.stamp.refused")}</span>
    ) : state.state === "deselected" ? (
      <span className={styles.stamp}>{t("shareBundle.stamp.deselected")}</span>
    ) : needsChoice ? (
      <span className={`${styles.stamp} ${styles.warn}`}>{t("shareBundle.stamp.chooseAgent")}</span>
    ) : item.status === "renamed" ? (
      <span className={`${styles.stamp} ${styles.warn}`}>{t("shareBundle.stamp.renamed")}</span>
    ) : isContainer(item) ? (
      <span className={`${styles.stamp} ${styles.ok}`}>{t("shareBundle.stamp.notes")}</span>
    ) : (
      <span className={`${styles.stamp} ${styles.ok}`}>{t("shareBundle.stamp.newCopy")}</span>
    );
  const notes = item.memory ?? item.notebook;
  const emptyStamp =
    empty && state.state === "import" ? (
      <span className={`${styles.stamp} ${styles.warn}`} data-testid="share-arrives-empty">
        {t("shareBundle.stamp.arrivesEmpty")}
      </span>
    ) : null;
  return (
    <li className={styles.row} data-testid={`share-preview-row-${item.key}`} data-state={state.state}>
      {reused ? (
        <span className={`${styles.check} ${styles.reusedMark}`} aria-hidden>
          <Lock size={14} />
        </span>
      ) : (
        <label className={styles.check} htmlFor={inputId}>
          <input
            id={inputId}
            type="checkbox"
            checked={checked && !serverRefused}
            disabled={disabled || serverRefused}
            aria-label={t("shareBundle.preview.importRow", { kind: badge(item.kind, secret), title: item.title })}
            onChange={onToggle}
          />
        </label>
      )}
      <div className={styles.name}>
        <span className={styles.title}>
          <span className={styles.kind}>{badge(item.kind, secret)}</span>
          {item.title}
        </span>
        <span className={styles.line}>
          {notes ? (
            <>
              {t("shareBundle.preview.notesNew", { n: String(notes.counts.new) })}
              {notes.counts.held ? ` · ${t("shareBundle.notes.counts.held", { n: String(notes.counts.held) })}` : ""}
              {notes.counts.refused
                ? ` · ${t("shareBundle.notes.counts.refused", { n: String(notes.counts.refused) })}`
                : ""}
              {into ? (
                <>
                  {" "}
                  {rich(t("shareBundle.preview.into", protect({ into })), [(s) => <b>{s}</b>])}
                </>
              ) : null}
            </>
          ) : (
          <b>{item.id}</b>
          )}
          {notes ? null : reused ? (
            <>
              {" "}
              {rich(t("shareBundle.preview.alreadyHereAs", protect({ dest: item.dest ?? "" })), [(s) => <b>{s}</b>])}
            </>
          ) : item.dest && item.dest !== item.id ? (
            <>
              {" → "}
              <b>{item.dest}</b>
            </>
          ) : item.dest ? (
            ` → ${t("shareBundle.preview.newCopy")}`
          ) : null}
          {item["mission-plan"]
            ? ` · ${countsText(item["mission-plan"])} · ${t("shareBundle.preview.runsNothing")}`
            : null}
          {item.specialist
            ? ` · ${t("shareBundle.preview.version1")} · ${t("shareBundle.preview.capacity", { n: String(item.specialist.capacity) })}${
                item.specialist.skills.length
                  ? ` · ${t("shareBundle.preview.pins", {
                      skills: item.specialist.skills.map((sk) => item.uses.find((u) => u.from === sk)?.to ?? sk).join(", "),
                    })}`
                  : ""
              }`
            : item.template
              ? ` · ${t("shareBundle.preview.fields", { count: item.template.fields, n: String(item.template.fields) })}${
                  item.template.images
                    ? ` · ${t("shareBundle.preview.images", { count: item.template.images, n: String(item.template.images) })}`
                    : ""
                }${item.template.variables.length ? ` · ${t("shareBundle.preview.uses", { list: item.template.variables.join(", ") })}` : ""}`
              : item.variable
                ? ` · ${item.variable.kind === "secret_file" ? t("shareBundle.preview.secretFile") : item.variable.kind === "secret" ? t("shareBundle.preview.secret") : item.variable.value_type}`
                : item.uses.length
                  ? ` · ${t("shareBundle.preview.uses", { list: item.uses.map((u) => u.to).join(", ") })}`
                  : ""}
        </span>
        {empty && state.state === "import" && (
          <span className={styles.why}>
            {secret ? t("shareBundle.preview.emptySecret") : t("shareBundle.preview.emptyValue")}
          </span>
        )}
        {reused && (
          <span className={styles.why} data-testid="share-reused">
            {t("shareBundle.preview.reused", { dest: item.dest })}
          </span>
        )}
        {state.state === "refused" && <span className={`${styles.why} ${styles.down}`}>{state.reason}</span>}
        {state.state !== "refused" && item.status === "renamed" && (
          <span className={`${styles.why} ${styles.warn}`}>
            {item.kind === "variable"
              ? t("shareBundle.renamed.variable", { id: item.id })
              : t("shareBundle.renamed.other", { kind: item.kind, id: item.id })}{" "}
            {item.uses.length && item.kind === "specialist"
              ? t("shareBundle.renamed.yoursPinned", { dest: item.dest })
              : item.uses.length
              ? t("shareBundle.renamed.yoursRewritten", { dest: item.dest })
              : usedBy
                ? t("shareBundle.renamed.yoursPointed", { dest: item.dest, usedBy })
                : t("shareBundle.renamed.yours", { dest: item.dest })}
          </span>
        )}
        {already && !serverRefused && (
          <span className={`${styles.why} ${styles.warn}`} data-testid="already-imported">
            {t("shareBundle.preview.already", { copy: already })}
          </span>
        )}
        {state.state === "import" && settle}
        {notes && !serverRefused && <ShareNotes view={notes} label={t("shareBundle.preview.notesIn", { title: item.title })} />}
        {notes && !serverRefused && state.state === "import" && (
          <span className={styles.why}>{rich(t("shareBundle.preview.notesBeside"), [(s) => <code>{s}</code>])}</span>
        )}
        {!serverRefused && !reused && <Files item={item} />}
      </div>
      <div className={styles.state}>
        {stamp}
        {emptyStamp}
      </div>
    </li>
  );
}

const OUTCOME: Record<string, { readonly word: string; tone: string; icon: ReactNode }> = {
  created: { get word() { return tr("shareBundle.outcome.created"); }, tone: styles.ok, icon: <Check size={16} aria-hidden /> },
  reused: { get word() { return tr("shareBundle.stamp.reused"); }, tone: styles.muted, icon: <Check size={16} aria-hidden /> },
  refused: { get word() { return tr("shareBundle.stamp.refused"); }, tone: styles.down, icon: <Ban size={16} aria-hidden /> },
  failed: { get word() { return tr("shareBundle.outcome.failed"); }, tone: styles.down, icon: <X size={16} aria-hidden /> },
  skipped: { get word() { return tr("shareBundle.outcome.skipped"); }, tone: styles.muted, icon: <ArrowRight size={16} aria-hidden /> },
  not_selected: { get word() { return tr("shareBundle.outcome.notSelected"); }, tone: styles.muted, icon: <span aria-hidden /> },
  stale: { get word() { return tr("shareBundle.common.previewAgain"); }, tone: styles.warn, icon: <RefreshCw size={16} aria-hidden /> },
};

function ResultRow({
  item,
  onOpen,
  empty = false,
  secret = false,
  notes,
}: {
  item: ShareResultItem;
  onOpen: () => void;
  /** The preview's view of a memory container, to name its notes (#1714 P4). */
  notes?: SharePreviewItem["memory"];
  /** A variable created without a value (a secret always): its link says to set it. */
  empty?: boolean;
  secret?: boolean;
}) {
  const t = useT();
  const o = OUTCOME[item.status] ?? OUTCOME.failed;
  const tally = item.memory;
  const href =
    item.status === "created" || (tally && tally.counts.created + tally.counts.already > 0)
      ? linkTo({ kind: item.kind, dest: item.dest ?? tally?.scope ?? null })
      : null;
  const fill = empty && item.status === "created";
  return (
    <li className={styles.row} data-testid={`share-result-row-${item.key}`} data-status={item.status}>
      <span className={`${styles.mark} ${o.tone}`}>{o.icon}</span>
      <div className={styles.name}>
        <span className={styles.title}>
          <span className={styles.kind}>{badge(item.kind, secret)}</span>
          {item.title}
        </span>
        <span className={styles.line}>
          {tally ? (
            <ShareNotesOutcome tally={tally} view={notes} />
          ) : (
            <>
          {item.dest ?? item.id}
          {fill ? ` · ${t("shareBundle.result.notSet")}` : ""}
          {item.status === "reused"
            ? ` ${t("shareBundle.result.yoursReused")}`
            : item.dest && item.dest !== item.id
              ? ` ${t("shareBundle.result.renamedFrom", { id: item.id })}`
              : ""}
            </>
          )}
        </span>
        {item.reason && <span className={`${styles.why} ${o.tone}`}>{item.reason}</span>}
        {fill && (
          <span className={styles.why}>{t("shareBundle.result.arrivedEmpty")}</span>
        )}
      </div>
      <div className={styles.state}>
        <span className={`${styles.stamp} ${o.tone}`}>{o.word}</span>
        {href && (
          <Link className={styles.open} to={href} onClick={onOpen}>
            {fill ? t("shareBundle.result.setValue") : t("shareBundle.result.open")}
            <ChevronRight size={14} aria-hidden />
          </Link>
        )}
      </div>
    </li>
  );
}

/** How many copies the library says came from this bundle (GET /api/share/imports: each entry's
 *  `bundle` is the digest). Anything but a well-formed list (a failed read, the server's 503 for
 *  an unreadable record, a stub `{}`) is `null`: unknown, so the preview holds everything
 *  unticked rather than failing open. */
async function copiesFrom(digest: string): Promise<number | null> {
  try {
    const value = await Promise.resolve().then(() => api.shareImports());
    const imports = value && typeof value === "object" ? (value as { imports?: unknown }).imports : null;
    if (!imports || typeof imports !== "object" || Array.isArray(imports)) return null;
    return Object.values(imports as Record<string, unknown>).filter(
      (v) => !!v && typeof v === "object" && (v as { bundle?: unknown }).bundle === digest,
    ).length;
  } catch {
    return null;
  }
}

/** Where a container's notes go, in words: the project, or the notebook there of the specialist
 *  this import creates. */
function intoText(preview: SharePreview, item: SharePreviewItem, into: NotesInto): string {
  if (item.kind !== "notebook") return into.name;
  const spec = preview.items.find((i) => i.key === item.depends_on[0]);
  return tr("shareBundle.preview.notebookIn", { specialist: spec?.dest ?? item.id, project: into.name });
}

function asResult(value: unknown): ShareResult | null {
  if (!value || typeof value !== "object") return null;
  const r = value as { items?: unknown; token?: unknown };
  if (typeof r.token !== "string" || !Array.isArray(r.items)) return null;
  return value as ShareResult;
}

function ImportDialog({
  onClose,
  onImported,
  memory,
  notesInto,
}: {
  onClose: () => void;
  onImported: () => void;
  memory: ImportMemory;
  /** Library → Memory (#1714 P4): the project a file's notes go into. Without it (any other
   *  section), a file's notes can't be imported here, and say where they can. */
  notesInto?: NotesInto;
}) {
  const t = useT();
  const brand = useBrand();
  const [phase, setPhase] = useState<Phase>({ at: "pick" });
  const [file, setFile] = useState<File | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [over, setOver] = useState(false);
  const [error, setError] = useState<Said>("");
  const input = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  const created = useRef(false);
  // What earlier confirms of THIS bundle created (by digest, from the page-level memory): a fresh
  // preview of the same file starts with them unticked and labelled, never ticked again.
  const [alreadyView, setAlreadyView] = useState<ReadonlyMap<string, { dest: string; token: string }>>(
    new Map(),
  );
  // Copies the library says came from this bundle, and whether nothing starts ticked because what
  // was applied isn't known item by item (a reload, another tab, an unclear confirm).
  const [fromLibrary, setFromLibrary] = useState<number | null>(0);
  // Files this preview couldn't show: importing them needs an explicit acknowledgement.
  const [ack, setAck] = useState(false);
  const [held, setHeld] = useState(false);
  // What each imported specialist runs on (#1714 P2): the server-settled suggestion, else nothing
  // chosen yet; and the server's reason for a choice it refused (a 422 `settle`).
  const [choices, setChoices] = useState<Map<string, ShareChoice>>(new Map());
  const [problems, setProblems] = useState<Record<string, string>>({});
  const roster = useEngineRoster();
  const done = useRef<HTMLButtonElement>(null);
  const settle = useRef<HTMLButtonElement>(null);
  const frozenNow = phase.at === "preview" || phase.at === "confirming" ? phase.frozen : undefined;
  useEffect(() => () => void (live.current = false), []);
  useEffect(() => {
    if (phase.at === "result") done.current?.focus();
  }, [phase.at]);
  useEffect(() => {
    if (frozenNow && phase.at === "preview") settle.current?.focus();
  }, [frozenNow, phase.at]);
  const busy = phase.at === "checking" || phase.at === "confirming";
  const close = () => {
    if (created.current) onImported();
    onClose();
  };
  const check = async (f: File) => {
    setFile(f);
    setError("");
    if (f.size > MAX_BUNDLE_BYTES) {
      setPhase({ at: "pick", error: keep("shareBundle.import.tooLarge", { name: f.name, max: sizeText(MAX_BUNDLE_BYTES) }) });
      return;
    }
    setPhase({ at: "checking" });
    try {
      const answered = asPreview(await api.sharePreview(f));
      if (!live.current) return;
      if (!answered) throw new KeptError(keep("shareBundle.import.previewUnreadable"));
      // Notes need a project whose memory is on: without one they are refused here, with where to
      // import them instead (the server would refuse them at confirm anyway). The phase keeps the
      // server's answer and the rule is applied again at each render, so its reason reads in the
      // language shown.
      const preview = notesRule(answered, notesInto);
      const digest = preview.bundle.digest;
      const known = new Map(memory.created.get(digest) ?? []);
      const library = await copiesFrom(digest);
      if (!live.current) return;
      // Nothing starts ticked when copies of this bundle may exist that this page can't name.
      const hold =
        memory.unclear.has(digest) || library === null || (library > known.size && library > 0);
      const labelled = new Map([...known].filter(([, v]) => v.token !== preview.token));
      setAlreadyView(labelled);
      setFromLibrary(library);
      setHeld(hold);
      setAck(false);
      setProblems({});
      setChoices(
        new Map(
          preview.items
            .filter((i) => i.kind === "specialist" && i.specialist)
            .map((i) => [i.key, i.specialist!.settled ?? NO_CHOICE]),
        ),
      );
      setSelected(
        hold
          ? new Set()
          : initialSelection(preview, new Map([...labelled].map(([k, v]) => [k, v.dest]))),
      );
      setPhase({ at: "preview", preview: answered });
    } catch (e) {
      // A 503 is the server being full or busy (staging_full), not this file being refused.
      if (live.current)
        setPhase({ at: "pick", error: errorText(e), busy: e instanceof ApiError && e.status === 503 });
    }
  };
  const confirm = async (preview: SharePreview, frozen?: "unclear" | "selection") => {
    setPhase({ at: "confirming", preview, frozen });
    setError("");
    try {
      const chosen = settleFor(preview);
      const notes = !!notesInto && preview.items.some((i) => isContainer(i) && selected.has(i.key));
      const result = asResult(
        notes
          ? await api.shareConfirm(preview.token, [...selected], chosen, notesInto!.id)
          : chosen
            ? await api.shareConfirm(preview.token, [...selected], chosen)
            : await api.shareConfirm(preview.token, [...selected]),
      );
      if (!live.current) return;
      if (!result) throw new KeptError(keep("shareBundle.import.answerUnreadable"));
      const digest = preview.bundle.digest;
      const record = memory.created.get(digest) ?? new Map();
      // Notes aren't copies: importing them again only adds what isn't already here, so they are
      // never held back as "already imported".
      for (const item of result.items)
        if (item.status === "created" && item.dest && !isContainer(item))
          record.set(item.key, { dest: item.dest, token: preview.token });
      memory.created.set(digest, record);
      if (result.items.some((i) => i.status === "created" || (i.memory?.counts.created ?? 0) > 0))
        created.current = true;
      // A failed item may still have been published (the server couldn't tell): a fresh preview of
      // this bundle starts with nothing ticked.
      // (A notes item's failure isn't: importing notes again only adds what isn't already here.)
      if (result.items.some((i) => i.status === "failed" && !isContainer(i))) memory.unclear.add(digest);
      setPhase({ at: "result", preview, result });
    } catch (e) {
      if (!live.current) return;
      const status = e instanceof ApiError ? e.status : 0;
      const reason = e instanceof ApiError ? (e.record as { reason?: string } | undefined)?.reason : undefined;
      if (reason === "settle" && frozen !== "unclear") {
        // Refused before anything was written (#1714 P2): say which choice, keep it editable.
        const items = (e as ApiError).record as { items?: unknown } | undefined;
        setProblems(
          items?.items && typeof items.items === "object" ? (items.items as Record<string, string>) : {},
        );
        setError(errorText(e));
        setPhase({ at: "preview", preview });
      } else if (reason && STALE[reason]) setPhase({ at: "preview", preview, stale: reason });
      else if (frozen === "unclear" && reason !== "selection") {
        // Still unclear: a refusal of the retry doesn't prove the first confirm didn't land.
        setError(
          reason === "settle"
            ? keep("shareBundle.import.retryRefused")
            : errorText(e),
        );
        setPhase({ at: "preview", preview, frozen: "unclear" });
      } else if (reason === "selection") {
        memory.unclear.add(preview.bundle.digest);
        // The server already holds a confirm of this preview: items may exist. Nothing here may
        // be re-selected or re-previewed blindly; the library is re-read on close.
        created.current = true;
        setPhase({ at: "preview", preview, frozen: "selection" });
      } else if (status >= 400 && status < 500) {
        // A refusal before anything was applied (422, 404): the preview stays editable.
        setError(errorText(e));
        setPhase({ at: "preview", preview });
      } else {
        // A lost response or a server/storage error: the confirm may have landed. Only the same
        // selection may be sent again (a retry never makes a second copy).
        memory.unclear.add(preview.bundle.digest);
        created.current = true;
        setError(errorText(e));
        setPhase({ at: "preview", preview, frozen: "unclear" });
      }
    }
  };
  const again = () => file && void check(file);
  const agentFacts = (id: string) => {
    const e = roster.engines.find((x) => x.id === id);
    return e && { starts: e.kind === "agent" && eligibleFor(e, "new"), skills: !!e.tools?.mcp };
  };
  /** The specialists this confirm would create that still need a valid choice. */
  const unsettled = (preview: SharePreview, states: ReturnType<typeof previewStates>) =>
    preview.items.filter(
      (i) =>
        i.kind === "specialist" &&
        i.specialist &&
        states.get(i.key)?.state === "import" &&
        (choiceProblem(i, choices.get(i.key) ?? NO_CHOICE, agentFacts) !== null || !!problems[i.key]),
    );
  /** `settle` for the confirm: each selected specialist's choice, or undefined without any. */
  function settleFor(preview: SharePreview): Record<string, ShareChoice> | undefined {
    const out: Record<string, ShareChoice> = {};
    for (const i of preview.items)
      if (i.kind === "specialist" && i.status !== "refused" && selected.has(i.key) && choices.get(i.key)?.engine)
        out[i.key] = choices.get(i.key)!;
    return Object.keys(out).length ? out : undefined;
  }

  let body: ReactNode;
  let foot: ReactNode;
  if (phase.at === "pick" || phase.at === "checking") {
    body = (
      <>
        {phase.at === "pick" && phase.error && (
          <Banner
            tone={phase.busy ? "warn" : "down"}
            icon={phase.busy ? <RefreshCw size={16} aria-hidden /> : <Ban size={16} aria-hidden />}
            title={phase.busy ? t("shareBundle.import.busyTitle") : t("shareBundle.import.refusedTitle")}
          >
            {said(t, phase.error)} {t("shareBundle.import.nothingRead")}
          </Banner>
        )}
        {phase.at === "checking" ? (
          <div className={styles.drop} role="status">
            <RefreshCw size={28} aria-hidden />
            <b>{t("shareBundle.import.checking", { name: file?.name ?? "" })}</b>
            <span>{t("shareBundle.import.verifying")}</span>
          </div>
        ) : (
          <div
            className={`${styles.drop} ${over ? styles.dropActive : ""}`}
            data-testid="share-drop"
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(false);
              const f = e.dataTransfer.files[0];
              if (f) void check(f);
            }}
          >
            <Upload size={28} aria-hidden />
            <b>{t("shareBundle.import.chooseTitle")}</b>
            <span>{t("shareBundle.import.dropHint", { max: sizeText(MAX_BUNDLE_BYTES) })}</span>
            <input
              ref={input}
              className={styles.hiddenInput}
              type="file"
              accept=".battlelab,application/x-tar"
              aria-label={t("shareBundle.import.fileLabel")}
              data-testid="share-file"
              tabIndex={-1}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void check(f);
              }}
            />
            <button className={buttons.ghost} onClick={() => input.current?.click()}>
              {phase.error ? t("shareBundle.import.chooseAnother") : t("shareBundle.import.chooseFile")}
            </button>
          </div>
        )}
      </>
    );
    foot = (
      <>
        <span className={styles.sum} />
        <button className={buttons.ghost} disabled={busy} onClick={close}>
          {t("shareBundle.common.cancel")}
        </button>
      </>
    );
  } else if (phase.at === "preview" || phase.at === "confirming") {
    const raw = phase.preview;
    const preview = notesRule(raw, notesInto);
    const labelled = new Map(
      [...alreadyView].filter(([, v]) => v.token !== preview.token).map(([k, v]) => [k, v.dest]),
    );
    const states = previewStates(preview.items, selected, labelled);
    const frozen = phase.frozen;
    const will = preview.items.filter((i) => states.get(i.key)?.state === "import");
    const reusedItems = preview.items.filter((i) => states.get(i.key)?.state === "reused");
    const wont = preview.items.filter((i) => !["import", "reused"].includes(states.get(i.key)?.state ?? ""));
    const renamed = will.filter((i) => i.status === "renamed").length;
    const refused = wont.filter((i) => states.get(i.key)?.state === "refused").length;
    // Files the operator is about to import without having been able to read them here.
    const blind = will.reduce((n, i) => n + unshown(i), 0);
    const waiting = unsettled(preview, states);
    const empties = will.filter((i) => i.variable?.arrives_empty).length;
    const notesNew = will.reduce((n, i) => n + ((i.memory ?? i.notebook)?.counts.new ?? 0), 0);
    const notesHeld = will.reduce((n, i) => n + ((i.memory ?? i.notebook)?.counts.held ?? 0), 0);
    const stale = phase.at === "preview" ? phase.stale : undefined;
    const toggle = (key: string) => {
      setAck(false);
      setSelected((old) => {
        const next = new Set(old);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    };
    const rows = (list: SharePreviewItem[]) => (
      <ul className={styles.list}>
        {list.map((item) => (
          <PreviewRow
            key={item.key}
            into={isContainer(item) && notesInto ? intoText(preview, item, notesInto) : undefined}
            item={item}
            state={states.get(item.key)!}
            checked={selected.has(item.key)}
            disabled={busy || !!stale || !!frozen}
            onToggle={() => toggle(item.key)}
            already={labelled.get(item.key)}
            usedBy={item.kind === "skill" || item.kind === "variable" ? usersOf(preview, item.key) : null}
            needsChoice={waiting.some((w) => w.key === item.key)}
            settle={
              item.specialist ? (
                <SettleFields
                  item={item}
                  choice={choices.get(item.key) ?? NO_CHOICE}
                  disabled={busy || !!stale || !!frozen}
                  problem={problems[item.key]}
                  focusProblem={item.key === preview.items.find((i) => problems[i.key])?.key}
                  onChange={(next) => {
                    setChoices((old) => new Map(old).set(item.key, next));
                    const rest = Object.fromEntries(Object.entries(problems).filter(([k]) => k !== item.key));
                    setProblems(rest);
                    // The refusal was about the choices: once none is left, its banner goes too.
                    if (problems[item.key] && !Object.keys(rest).length) setError("");
                  }}
                />
              ) : undefined
            }
          />
        ))}
      </ul>
    );
    body = (
      <>
        {stale && (
          <Banner
            icon={<RefreshCw size={16} aria-hidden />}
            title={stale === "expired" ? t("shareBundle.import.expiredTitle") : t("shareBundle.import.previewAgainTitle")}
          >
            {STALE[stale]?.()}
          </Banner>
        )}
        {fromLibrary === null && !frozen && (
          <Banner icon={<AlertTriangle size={16} aria-hidden />} title={t("shareBundle.import.uncheckedTitle")}>
            {t("shareBundle.import.nothingTicked")}
          </Banner>
        )}
        {fromLibrary !== null && fromLibrary > 0 && !frozen && (
          <Banner
            icon={<AlertTriangle size={16} aria-hidden />}
            title={t("shareBundle.import.copiesBefore", { count: fromLibrary, n: String(fromLibrary) })}
          >
            {held ? t("shareBundle.import.heldAgain") : t("shareBundle.import.untickedAgain")}
          </Banner>
        )}
        {fromLibrary === 0 && held && !frozen && (
          <Banner icon={<AlertTriangle size={16} aria-hidden />} title={t("shareBundle.import.earlierTitle")}>
            {t("shareBundle.import.nothingTicked")}
          </Banner>
        )}
        {frozen === "unclear" && (
          <Banner tone="down" icon={<AlertTriangle size={16} aria-hidden />} title={t("shareBundle.import.unclearTitle")}>
            {error ? `${said(t, error)} ` : ""}
            {t("shareBundle.import.unclearBody")}
          </Banner>
        )}
        {frozen === "selection" && (
          <Banner tone="down" icon={<AlertTriangle size={16} aria-hidden />} title={t("shareBundle.import.confirmedTitle")}>
            {t("shareBundle.import.confirmedBody")}
          </Banner>
        )}
        {error && !frozen && (
          <Banner tone="down" icon={<Ban size={16} aria-hidden />} title={t("shareBundle.import.failed")}>
            {said(t, error)}
          </Banner>
        )}
        <Banner icon={<AlertTriangle size={16} aria-hidden />} title={t("shareBundle.import.unsignedTitle")}>
          {t("shareBundle.import.unsignedBody")}
        </Banner>
        {notesInto && preview.items.some(isContainer) && (
          <dl className={styles.dest} data-testid="share-notes-into">
            <dt>{t("shareBundle.import.notesInto")}</dt>
            <dd>
              <b>{notesInto.name}</b>
              <span className={notesInto.enabled ? styles.ok : styles.why}>
                {notesInto.enabled ? t("shareBundle.import.memoryOn") : t("shareBundle.import.memoryOff")}
              </span>
            </dd>
          </dl>
        )}
        <dl className={styles.meta} data-testid="share-bundle-meta">
          <dt>{t("shareBundle.import.file")}</dt>
          <dd>
            {file?.name ?? t("shareBundle.import.bundle")} · {sizeText(preview.bundle.size)}
          </dd>
          <dt>{t("shareBundle.import.made")}</dt>
          <dd>
            {preview.bundle.created_at} ·{" "}
            {t("shareBundle.import.madeBy", { product: brand.name, version: preview.bundle.app_version })}
            {preview.bundle.source ? ` · ${t("shareBundle.import.source", { source: preview.bundle.source })}` : ""}
          </dd>
          <dt>{t("shareBundle.import.digestLabel")}</dt>
          <dd>
            {t("shareBundle.import.digest", {
              head: preview.bundle.digest.slice(0, 4),
              tail: preview.bundle.digest.slice(-4),
              items: String(preview.bundle.items),
              files: String(preview.bundle.files),
            })}
          </dd>
        </dl>
        {!will.length && !wont.some((i) => states.get(i.key)?.state === "deselected") && (
          <Banner tone="down" icon={<Ban size={16} aria-hidden />} title={t("shareBundle.import.nothingTitle")}>
            {t("shareBundle.import.nothingBody")}
          </Banner>
        )}
        {!!reusedItems.length && (
          <section aria-label={t("shareBundle.import.alreadyHere")}>
            <h3 className={styles.group}>
              {t("shareBundle.import.alreadyHere")}{" "}
              <span>{t("shareBundle.import.reusedNotCopied", { n: String(reusedItems.length) })}</span>
            </h3>
            {rows(reusedItems)}
          </section>
        )}
        {!!will.length && (
          <section aria-label={t("shareBundle.import.willImport")}>
            <h3 className={styles.group}>
              {t("shareBundle.import.willImport")}{" "}
              <span>
                {t("shareBundle.import.selectedOf", {
                  n: String(will.length),
                  total: String(preview.items.length - reusedItems.length),
                })}
              </span>
            </h3>
            {rows(will)}
          </section>
        )}
        {!!wont.length && (
          <section aria-label={t("shareBundle.import.wontImport")}>
            <h3 className={styles.group}>
              {t("shareBundle.import.wontImport")} <span>// {wont.length}</span>
            </h3>
            {rows(wont)}
          </section>
        )}
        {blind > 0 && !frozen && (
          <label className={styles.ack} data-testid="share-blind-ack">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>{t("shareBundle.import.blindAck", { count: blind, n: String(blind) })}</span>
          </label>
        )}
      </>
    );
    foot = (
      <>
        <p className={styles.sum} data-testid="share-preview-summary">
          <b>{t("shareBundle.import.toImport", { n: String(will.length) })}</b>
          {reusedItems.length ? ` · ${t("shareBundle.import.nReused", { n: String(reusedItems.length) })}` : ""}
          {renamed ? ` · ${t("shareBundle.import.nRenamed", { n: String(renamed) })}` : ""}
          {refused ? ` · ${t("shareBundle.notes.counts.refused", { n: String(refused) })}` : ""}
          {waiting.length
            ? ` · ${t("shareBundle.import.needAgent", { count: waiting.length, n: String(waiting.length) })}`
            : ""}
          {notesNew ? ` · ${t("shareBundle.import.notesNew", { count: notesNew, n: String(notesNew) })}` : ""}
          {notesHeld ? ` · ${t("shareBundle.notes.counts.held", { n: String(notesHeld) })}` : ""}
          {empties ? ` · ${t("shareBundle.import.arriveEmpty", { count: empties, n: String(empties) })}` : ""}
          {blind > 0 && !ack ? ` · ${t("shareBundle.import.unreviewed", { count: blind, n: String(blind) })}` : ""}{" "}
          · {t("shareBundle.import.nothingChanges")}
        </p>
        {frozen ? (
          <button
            ref={frozen === "selection" ? settle : undefined}
            className={buttons.ghost}
            disabled={busy}
            onClick={close}
          >
            {t("shareBundle.common.close")}
          </button>
        ) : (
          <button className={buttons.ghost} disabled={busy} onClick={() => setPhase({ at: "pick" })}>
            {t("shareBundle.common.back")}
          </button>
        )}
        {frozen === "selection" ? null : frozen === "unclear" ? (
          <button ref={settle} className={buttons.primary} disabled={busy} onClick={() => void confirm(raw, "unclear")}>
            <RefreshCw size={16} aria-hidden />
            {phase.at === "confirming" ? t("shareBundle.import.tryingAgain") : t("shareBundle.import.trySame")}
          </button>
        ) : stale ? (
          <button className={buttons.primary} disabled={busy || !file} onClick={again}>
            <RefreshCw size={16} aria-hidden />
            {t("shareBundle.common.previewAgain")}
          </button>
        ) : (
          <button
            className={buttons.primary}
            disabled={busy || !will.length || (blind > 0 && !ack) || waiting.length > 0}
            onClick={() => void confirm(raw)}
          >
            {phase.at === "confirming"
              ? t("shareBundle.import.importing")
              : t("shareBundle.import.importN", { count: will.length, n: String(will.length) })}
          </button>
        )}
      </>
    );
  } else {
    const { result } = phase;
    const byKey = new Map(phase.preview.items.map((i) => [i.key, i]));
    const shown = result.items.filter((i) => i.status !== "not_selected");
    const count = (s: string) => shown.filter((i) => i.status === s).length;
    const terminal = shown.filter((i) => i.status === "failed" && i.retry === false).length;
    const retriable = count("failed") - terminal;
    // What the operator chose and BattleLab attempted: refusals were never going to be created.
    const chosen = shown.filter((i) => i.status !== "refused" && i.status !== "reused").length;
    body = (
      <>
        {result.repreview && (
          <Banner icon={<RefreshCw size={16} aria-hidden />} title={t("shareBundle.result.repreviewTitle")}>
            {STALE[result.repreview]?.()} {t("shareBundle.result.stayImported")}
          </Banner>
        )}
        <p className={styles.prose} role="status">
          {rich(
            t(
              "shareBundle.result.summary",
              protect({ created: String(count("created")), count: chosen, n: String(chosen) }),
            ),
            [(s) => <b>{s}</b>],
          )}
          {shown.some(isContainer) ? ` ${t("shareBundle.result.notesBeside")}` : ""}
        </p>
        <ul className={styles.list}>
          {shown.map((item) => (
            <ResultRow
              key={item.key}
              item={item}
              onOpen={close}
              empty={!!byKey.get(item.key)?.variable?.arrives_empty}
              secret={!!byKey.get(item.key)?.variable && byKey.get(item.key)!.variable!.kind !== "text"}
              notes={byKey.get(item.key)?.memory ?? byKey.get(item.key)?.notebook}
            />
          ))}
        </ul>
      </>
    );
    foot = (
      <>
        <p className={styles.sum}>
          <b>{t("shareBundle.result.nCreated", { n: String(count("created")) })}</b>
          {count("reused") ? ` · ${t("shareBundle.import.nReused", { n: String(count("reused")) })}` : ""}
          {count("failed") ? ` · ${t("shareBundle.notes.counts.failed", { n: String(count("failed")) })}` : ""}
          {count("skipped") ? ` · ${t("shareBundle.result.nSkipped", { n: String(count("skipped")) })}` : ""}
          {count("refused") ? ` · ${t("shareBundle.notes.counts.refused", { n: String(count("refused")) })}` : ""}
        </p>
        {/* A failure recorded for good (taken, a pinned skill that moved) only clears with a new
            preview; a retriable one is retried under this same preview, never re-imported. */}
        {(result.repreview || terminal > 0) && (
          <button className={buttons.ghost} onClick={again} disabled={!file}>
            <RefreshCw size={16} aria-hidden />
            {t("shareBundle.common.previewAgain")}
          </button>
        )}
        {!result.repreview && retriable > 0 && (
          <button className={buttons.ghost} onClick={() => void confirm(phase.preview)}>
            <RefreshCw size={16} aria-hidden />
            {t("shareBundle.result.retryFailed")}
          </button>
        )}
        <button ref={done} className={buttons.primary} onClick={close}>
          {t("shareBundle.common.done")}
        </button>
      </>
    );
  }
  return (
    <Shell
      title={phase.at === "result" ? t("shareBundle.result.title") : t("shareBundle.import.title")}
      testId="share-import"
      busy={busy}
      onClose={close}
      foot={foot}
    >
      {body}
    </Shell>
  );
}

/** The Import… / Export… pair a Library section's header carries. */
export function ShareActions({
  kind,
  onImported,
  children,
  memory: notesInto,
}: {
  kind: ShareKind;
  onImported: () => void;
  /** Library → Memory (#1714 P4): the project open on the page, where notes are exported from
   *  and imported into. */
  memory?: NotesInto;
  /** The section's own primary action, kept beside the pair. */
  children?: ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState<"export" | "import" | null>(null);
  // Outlives each dialog: reopening Import… remembers what earlier imports of a file created.
  const memory = sharedImportMemory;
  return (
    <div className={styles.actions}>
      <button className={buttons.ghost} onClick={() => setOpen("import")}>
        <Upload size={16} aria-hidden />
        {t("shareBundle.actions.import")}
      </button>
      <button className={buttons.ghost} onClick={() => setOpen("export")}>
        <Download size={16} aria-hidden />
        {t("shareBundle.actions.export")}
      </button>
      {children}
      {open === "export" && <ExportDialog kind={kind} memory={notesInto} onClose={() => setOpen(null)} />}
      {open === "import" && (
        <ImportDialog onClose={() => setOpen(null)} onImported={onImported} memory={memory} notesInto={notesInto} />
      )}
    </div>
  );
}

/** The export dialog on its own, for a card's Export (#1924): the card's item starts chosen. */
export function ShareExportDialog(props: { kind: ShareKind; onClose: () => void; preselect?: string }) {
  return <ExportDialog {...props} />;
}

/** The import dialog on its own, for the Library's Import from file tile and a detail's Import…
 *  (#2144): the same wiring as the header's Import… — the page-level memory of what earlier
 *  imports of a file created, and `onImported` when results that created something are closed. */
export function ShareImportDialog(props: { onClose: () => void; onImported: () => void }) {
  return <ImportDialog {...props} memory={sharedImportMemory} />;
}

/** The *imported from a file* mark on a Library card. */
export function ImportedMark() {
  const t = useT();
  return (
    <span className={styles.imported} data-testid="imported-from-file">
      <FileText size={12} aria-hidden />
      {t("shareBundle.common.importedFromFile")}
    </span>
  );
}
