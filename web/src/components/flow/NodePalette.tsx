/** The parts a flow can be built from (#3013), straight from the node catalog: a new part of a
 *  source appears here without a change. Dropping or adding one only edits the draft. */
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useT } from "../../lib/i18n/useT";
import { ACTIONS_PATH, specialistPath } from "../../lib/routes";
import { settingsPath, type SettingsSectionId } from "../../routes/settingsTabs";
import type { FlowNode, FlowNodes } from "../../types/flowNodes";
import { MAX_ROLE_SKILLS } from "../playbooks/playbookDraft";
import buttons from "../ui/actionButton.module.css";
import { PART_MIME } from "./partDrag";
import { isStartPart } from "./startEdits";
import styles from "./palette.module.css";

type Translate = ReturnType<typeof useT>;
/** What is being built: a playbook takes steps and starts, an automation a start and an action. */
export type PaletteUse = "playbook" | "automation";

const isAction = (part: FlowNode) => part.now.includes("effect") && !!part.saves_as?.action;
const fits = (part: FlowNode, use: PaletteUse) =>
  isStartPart(part) || (use === "playbook" ? !!part.step : isAction(part));
const reasonOf = (part: FlowNode) => (part.step ? part.step.reason : part.reason);
/** Where a reason is put right: the server names the page, and for an action its settings section. */
const fixPath = (part: FlowNode) =>
  part.fix?.page === "connector"
    ? settingsPath("ai-hq", "hq-connectors")
    : part.fix?.page === "settings"
      ? settingsPath(part.fix.id as SettingsSectionId)
      : ACTIONS_PATH;
const kindOf = (part: FlowNode) =>
  isStartPart(part) ? "start" : part.step ? part.step.actor.kind : "action";
/** The parts under one heading, in the order they are read: what starts it comes first. */
function groupOf(part: FlowNode): string {
  if (isStartPart(part)) return "starts";
  return part.step ? part.source : "actions";
}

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
  if (part.source === "start")
    switch (part.op) {
      case "schedule":
        return { name: t("canvas.part.schedule"), hint: t("canvas.part.scheduleHint") };
      case "once":
        return { name: t("canvas.part.once"), hint: t("canvas.part.onceHint") };
      case "manual":
        return { name: t("canvas.part.manual"), hint: t("canvas.part.manualHint") };
    }
  if (part.source === "webhook") return { name: part.label, hint: t("canvas.part.webhookHint") };
  if (part.source === "connector")
    return { name: t("canvas.part.send", { name: part.label }), hint: part.detail };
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
    case "send_off":
      return t("canvas.reason.sendOff");
    case "needs_recipient":
      return t("canvas.reason.needsRecipient");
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
  const reason = reasonOf(part);
  return (
    <li
      className={styles.part}
      data-kind={kindOf(part)}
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
        <span>{reason ? (reason === "needs_setup" && part.detail) || reasonWords(t, reason) : hint}</span>
        {reason && part.source === "specialist" && (
          <Link to={specialistPath(part.type.slice("specialist:".length))}>
            {t("builder.fixSpecialist")}
          </Link>
        )}
        {reason && !part.step && (
          // A new tab: the draft stays where it is.
          <Link
            to={fixPath(part)}
            target="_blank"
          >
            {t("canvas.reason.setUp")}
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

export const NodePalette = memo(function NodePalette({
  parts,
  onPick,
  drag = false,
  autoFocus = false,
  use = "playbook",
}: {
  parts: PartsRead;
  onPick: (part: FlowNode) => void;
  /** Rows can be dragged onto the canvas. */
  drag?: boolean;
  autoFocus?: boolean;
  use?: PaletteUse;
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
  const usable = found.filter((p) => fits(p, use));
  // Steps are a playbook's business: an automation's palette doesn't mention them.
  const later = found.filter((p) => !fits(p, use) && !(use === "automation" && p.step));
  const groups = ["starts", ...(use === "playbook" ? ["step", "specialist"] : ["actions"])];
  const heading = (id: string) =>
    id === "starts"
      ? t("canvas.group.starts")
      : id === "actions"
        ? t("canvas.group.actions")
        : sourceName(t, id);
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
      {[...new Set([...groups, ...usable.map(groupOf)])].map((id) => {
        const rows = usable.filter((p) => groupOf(p) === id);
        if (!rows.length) return null;
        const missing = sources
          .filter((s) => rows.some((p) => p.source === s.id))
          .reduce((n, s) => n + s.total - listed(s.id), 0);
        return (
          <section key={id}>
            <h3>{heading(id)}</h3>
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
          <summary>
            {use === "playbook"
              ? t("builder.later", { n: String(later.length) })
              : t("canvas.later", { n: String(later.length) })}
          </summary>
          <p>{use === "playbook" ? t("builder.laterHint") : t("canvas.laterHint")}</p>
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
});
