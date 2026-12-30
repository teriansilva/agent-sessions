/** A step's agent on a phone, or wherever a window doesn't fit (#3004): the session's own pane in
 *  a full-height sheet over the flow. Closing it returns to the control that opened it. */
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

import { useSessionRow } from "../../app/useSessionRow";
import { parseSessionKey, sessionPathFromKey } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import { FilePanel } from "../files/FilePanel";
import { panelMode } from "../files/filePanelLayout";
import { useModalDrawer } from "../pulse/useModalDrawer";
import { RuntimeGate } from "../terminal/RuntimeGate";
import { Terminal } from "../terminal/Terminal";
import buttons from "../ui/actionButton.module.css";
import type { FlowAgent } from "./flowProjection";
import styles from "./flow.module.css";

/** The sheet covers the page, so no press is outside it: a menu, dialog or file viewer its pane
 *  opens above it must not close it. */
const EVERYWHERE = [{ current: document.body }];

interface Props {
  agent: FlowAgent;
  openerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** Said above the session: the step has moved on. */
  note: ReactNode;
}

export function AgentSheet({ agent, openerRef, onClose, note }: Props) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useModalDrawer({ active: true, panelRef, initialFocusRef: closeRef, triggerRef: openerRef, onClose, insideRefs: EVERYWHERE });
  // Files, as in a map window: a column where the pane can spare one, else over the pane.
  const row = useSessionRow(agent.key);
  // Kept once known: the row can be gone for one read.
  const [cwd, setCwd] = useState("");
  if (row?.cwd && row.cwd !== cwd) setCwd(row.cwd);
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesTrigger, setFilesTrigger] = useState<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const files = {
    filesOpen,
    onToggleFiles: (trigger?: HTMLElement | null) => {
      setFilesTrigger(trigger ?? null);
      setFilesOpen((was) => !was);
    },
    filesDisabledReason: cwd ? undefined : t("sessions.view.noFolder"),
  };
  const mode = panelMode(width);
  const at = parseSessionKey(agent.key)!;
  return createPortal(
    <div
      ref={panelRef}
      className={styles.sheet}
      role="dialog"
      aria-modal="true"
      aria-label={t("flow.agent.sheet", { title: agent.title })}
      data-testid="flow-agent-sheet"
    >
      <div className={styles.sheetHead}>
        <h2 className={styles.rowTitle}>{agent.title}</h2>
        <Link className={buttons.ghost} to={sessionPathFromKey(agent.key)!}>
          {t("flow.agent.full")}
        </Link>
        <button ref={closeRef} type="button" className={buttons.icon} aria-label={t("flow.close")} onClick={onClose}>
          ×
        </button>
      </div>
      {note}
      <div className={styles.sheetBody} ref={bodyRef}>
        <RuntimeGate engine={at.engine} id={at.uuid} host={files}>
          <Terminal engine={at.engine} id={at.uuid} {...files} />
        </RuntimeGate>
        {filesOpen && cwd && (
          <div className={styles.sheetFiles} data-mode={mode}>
            <FilePanel
              sessionKey={agent.key}
              cwd={cwd}
              paneWidth={width}
              persistOpen={false}
              contained={mode === "sheet"}
              returnFocusTo={filesTrigger}
              onClose={() => setFilesOpen(false)}
            />
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
