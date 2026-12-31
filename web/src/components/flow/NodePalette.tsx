/** The parts a flow can be built from (#3013), straight from the node catalog: a new part of a
 *  source appears here without a change. Dropping or adding one only edits the draft. */
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useT } from "../../lib/i18n/useT";
import { specialistPath } from "../../lib/routes";
import type { FlowNode, FlowNodes } from "../../types/flowNodes";
import { MAX_ROLE_SKILLS } from "../playbooks/playbookDraft";
import buttons from "../ui/actionButton.module.css";
import { PART_MIME } from "./partDrag";
import styles from "./palette.module.css";

type Translate = ReturnType<typeof useT>;

function sourceName(t: Translate, id: string): string {
  switch (id) {
    case "step":
      return t("builder.source.step");
    case "specialist":
      return t("builder.source.specialist");
    case "start":
      return t("builder.source.start");
    case "webhook":
      return t("builder.source.webhook");
    case "action":
      return t("builder.source.action");
    case "connector":
      return t("builder.source.connector");
    case "tool":
      return t("builder.source.tool");
    case "playbook":
      return t("builder.source.playbook");
    case "automation":
      return t("builder.source.automation");
    default:
      return t("builder.source.other");
  }
}

function partWords(t: Translate, part: FlowNode): { name: string; hint: string } {
  if (part.source === "step")
    switch (part.op) {
      case "agent":
        return { name: t("builder.kind.agent"), hint: t("builder.kind.agentHint") };
      case "operator":
        return { name: t("builder.kind.operator"), hint: t("builder.kind.operatorHint") };
      case "external":
        return { name: t("builder.kind.external"), hint: t("builder.kind.externalHint") };
      case "none":
        return { name: t("builder.kind.none"), hint: t("builder.kind.noneHint") };
    }
  const skills = part.step?.role?.skills;
  return {
    name: part.label || part.type,
    hint: skills ? skills.join(", ") || t("builder.noSkills") : part.detail,
  };
}

function reasonWords(t: Translate, reason: string): string {
  switch (reason) {
    case "archived":
      return t("builder.reason.archived");
    case "skills_missing":
      return t("builder.reason.skillsMissing");
    case "too_many_skills":
      return t("builder.reason.tooManySkills", { n: String(MAX_ROLE_SKILLS) });
    case "unreadable":
      return t("builder.reason.unreadable");
    default:
      return t("builder.reason.other");
  }
}

const Part = memo(function Part({
  part,
  drag,
  onPick,
}: {
  part: FlowNode;
  drag: boolean;
  onPick: (part: FlowNode) => void;
}) {
  const t = useT();
  const { name, hint } = partWords(t, part);
  const reason = part.step!.reason;
  return (
    <li
      className={styles.part}
      data-kind={part.step!.actor.kind}
      data-ready={!reason}
      data-part={part.type}
      draggable={drag && !reason}
      onDragStart={(e) => {
        e.dataTransfer.setData(PART_MIME, part.type);
        e.dataTransfer.effectAllowed = "copy";
      }}
    >
      <span className={styles.words}>
        <strong>{name}</strong>
        <span>{reason ? reasonWords(t, reason) : hint}</span>
        {reason && part.source === "specialist" && (
          <Link to={specialistPath(part.type.slice("specialist:".length))}>
            {t("builder.fixSpecialist")}
          </Link>
        )}
      </span>
      {!reason && (
        <button
          type="button"
          className={styles.add}
          aria-label={t("builder.add", { name })}
          onClick={() => onPick(part)}
        >
          +
        </button>
      )}
    </li>
  );
});

export interface PartsRead {
  data: FlowNodes | null;
  failed: boolean;
  reload: () => void;
}

export function NodePalette({
  parts,
  onPick,
  drag = false,
  autoFocus = false,
}: {
  parts: PartsRead;
  onPick: (part: FlowNode) => void;
  /** Rows can be dragged onto the canvas. */
  drag?: boolean;
  autoFocus?: boolean;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  // Stable for the rows: a search over 500 parts renders only what it changes.
  const latest = useRef(onPick);
  useLayoutEffect(() => {
    latest.current = onPick;
  });
  const pick = useCallback((part: FlowNode) => latest.current(part), []);
  const index = useMemo(
    () =>
      (parts.data?.nodes ?? []).map((part) => {
        const { name, hint } = partWords(t, part);
        return { part, text: `${name} ${hint} ${part.detail}`.toLowerCase() };
      }),
    [parts.data, t],
  );
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = index.filter((r) => words.every((w) => r.text.includes(w))).map((r) => r.part);
  const steps = found.filter((p) => p.step);
  const later = found.filter((p) => !p.step);
  const sources = parts.data?.sources ?? [];
  const listed = (id: string) => (parts.data?.nodes ?? []).filter((p) => p.source === id).length;
  return (
    <div className={styles.palette} data-testid="node-palette">
      <input
        type="search"
        className={styles.search}
        aria-label={t("builder.search")}
        placeholder={t("builder.search")}
        value={query}
        autoFocus={autoFocus}
        onChange={(e) => setQuery(e.target.value)}
      />
      {parts.failed && (
        <div role="alert" className={styles.problem}>
          {t("builder.loadFailed")}
          <button type="button" className={buttons.ghost} onClick={parts.reload}>
            {t("playbookEditor.page.retry")}
          </button>
        </div>
      )}
      {!parts.data && !parts.failed && <p role="status">{t("builder.loading")}</p>}
      {sources
        .filter((s) => s.reason === "unreadable")
        .map((s) => (
          <div key={s.id} role="alert" className={styles.problem}>
            {t("builder.sourceUnreadable", { source: sourceName(t, s.id) })}
            <button type="button" className={buttons.ghost} onClick={parts.reload}>
              {t("playbookEditor.page.retry")}
            </button>
          </div>
        ))}
      {sources.map((s) => {
        const rows = steps.filter((p) => p.source === s.id);
        if (!rows.length) return null;
        const missing = s.total - listed(s.id);
        return (
          <section key={s.id}>
            <h3>{sourceName(t, s.id)}</h3>
            <ul>
              {rows.map((part) => (
                <Part key={part.type} part={part} drag={drag} onPick={pick} />
              ))}
            </ul>
            {missing > 0 && (
              <p>{t("builder.notListed", { count: missing, n: String(missing) })}</p>
            )}
          </section>
        );
      })}
      {parts.data && !found.length && <p role="status">{t("builder.noMatch")}</p>}
      {later.length > 0 && (
        <details>
          <summary>{t("builder.later", { n: String(later.length) })}</summary>
          <p>{t("builder.laterHint")}</p>
          <ul className={styles.later}>
            {sources
              .map((s) => ({ id: s.id, n: later.filter((p) => p.source === s.id).length }))
              .filter((s) => s.n)
              .map((s) => (
                <li key={s.id}>
                  {t("builder.laterLine", { source: sourceName(t, s.id), n: String(s.n) })}
                </li>
              ))}
          </ul>
        </details>
      )}
    </div>
  );
}
