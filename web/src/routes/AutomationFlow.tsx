/** Workflows → Automations → one automation → Flow (#2981 P1a): what starts it, what it does and,
 *  when it runs a playbook, the mission's steps. `?run=` shows that run instead of the plan.
 *  `?edit=1` opens the same picture for changes (`AutomationBoard`); nothing is started here. A step's agent
 *  opens beside it, in a window or, where none fits, a sheet (#3004). */
import { useCallback, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";

import { StateWord } from "../components/automations/AutomationBits";
import styles from "../components/automations/automations.module.css";
import { useNowS } from "../components/automations/useAutomations";
import { AutomationBoard } from "../components/flow/AutomationBoard";
import { AgentSheet } from "../components/flow/AgentSheet";
import { FlowCanvas } from "../components/flow/FlowCanvas";
import { FlowHistory } from "../components/flow/FlowHistory";
import { FlowFacts, KindWord } from "../components/flow/FlowFacts";
import { MovedOn } from "../components/flow/MovedOn";
import { FlowList } from "../components/flow/FlowList";
import { type FlowAgent, flowAgents, MISSION, projectFlow, stepNode } from "../components/flow/flowProjection";
import { useAutomationFlow } from "../components/flow/useAutomationFlow";
import { useWorkspace } from "../components/overview/useWorkspace";
import buttons from "../components/ui/actionButton.module.css";
import flowStyles from "../components/flow/flow.module.css";
import { outcomeWord, whenWords } from "../lib/automations";
import { formatTime, siteLocale } from "../lib/i18n/format";
import { sessionPathFromKey } from "../lib/format";
import { said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { AUTOMATIONS_PATH, automationBoardPath, automationPath } from "../lib/routes";
import { useIsMobile } from "../lib/useIsMobile";

/** Keyed by the automation: another one starts from a clean page. */
export default function AutomationFlow() {
  const { id = "" } = useParams<{ id: string }>();
  const [params] = useSearchParams();
  return params.get("edit") === "1" ? <AutomationBoard key={id} id={id} /> : <FlowPage key={id} id={id} />;
}

function FlowPage({ id }: { id: string }) {
  const t = useT();
  const nowS = useNowS();
  const [params, setParams] = useSearchParams();
  const run = params.get("run");
  const { flow, at, error, missing, reload } = useAutomationFlow(id, run);
  const mobile = useIsMobile();
  const [view, setView] = useState<"canvas" | "list" | null>(null);
  const [folded, setFolded] = useState(false);
  const shown = view ?? (mobile ? "list" : "canvas");
  // The last picture outlives its run: while another run loads it is hidden, not unmounted, so an
  // open agent window keeps its connection and what is typed in it.
  const [last, setLast] = useState(flow);
  if (flow && flow !== last) setLast(flow);
  const drawn = flow ?? last;
  const picture = useMemo(() => (drawn ? projectFlow(drawn, folded, t) : null), [drawn, folded, t]);
  const a = drawn?.automation;

  const ws = useWorkspace({ stored: false });
  const [request, setRequest] = useState<FlowAgent | null>(null);
  const [sheet, setSheet] = useState<FlowAgent | null>(null);
  const [refused, setRefused] = useState<FlowAgent | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const agents = useMemo(() => (drawn ? flowAgents(drawn, t) : new Map<string, never>()), [drawn, t]);
  const anchorOf = useCallback(
    (key: string) => {
      const at = flow ? agents.get(key) : undefined;
      return at ? (folded ? MISSION : stepNode(at.agent.step)) : null;
    },
    [agents, flow, folded],
  );
  const isOpen = (key: string) => ws.windows.some((w) => w.actionKey === key);
  const full = ws.windows.length >= ws.cap;
  function openAgent(agent: FlowAgent, from: HTMLElement) {
    // A control inside the sheet goes away with it: the focus returns to the first opener.
    if (!sheet) opener.current = from;
    setRefused(null);
    if (mobile) setSheet(agent);
    else if (full && !isOpen(agent.key)) setRefused(agent);
    else {
      setView("canvas");
      setRequest(agent);
    }
  }
  const settled = useCallback(() => setRequest(null), []);
  const closeSheet = useCallback(() => setSheet(null), []);
  /** What a session that is open says once its step went on in a newer one. */
  const moved = (key: string) => {
    const at = agents.get(key);
    return at && at.newest.key !== key && !isOpen(at.newest.key) ? (
      <MovedOn key={key} title={at.agent.title} newest={at.newest} onOpenAgent={openAgent} />
    ) : null;
  };
  const [picked, setPicked] = useState<string | null>(null);
  const chosen = picture?.nodes.find((n) => n.id === picked) ?? null;
  const body = useRef<HTMLDivElement>(null);
  /** From the history: the canvas picks the step, the list goes to its row. */
  function show(step: string) {
    setFolded(false);
    setPicked(stepNode(step));
    if (shown === "canvas") return;
    requestAnimationFrame(() => {
      const row = body.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(stepNode(step))}"]`);
      row?.focus();
      row?.scrollIntoView({ block: "center" });
    });
  }
  const pick = (value: string) => setParams(value ? { run: value } : {}, { replace: true });
  // A run older than the newest ones still has its own entry while it is shown.
  const runs = flow ? [...flow.runs, ...(flow.run && !flow.runs.some((r) => r.id === flow.run!.id) ? [flow.run] : [])] : [];

  return (
    <div className={styles.page} data-testid="automation-flow">
      <div className={styles.stack}>
        <div className={styles.head}>
          <div className={styles.headText}>
            <span className={`nj-kicker ${styles.kicker}`}>
              <span className="nj-notch" aria-hidden="true" />
              <Link className={styles.link} to={AUTOMATIONS_PATH}>
                {t("automations.list.title")}
              </Link>
              {" // "}
              {a?.name ?? "…"}
            </span>
            <h1 className={styles.title}>{t("flow.title")}</h1>
            {a && (
              <div className={styles.summary}>
                <StateWord state={a.state} />
              </div>
            )}
          </div>
          <div className={styles.headActions}>
            <Link className={styles.ghost} to={automationPath(id, run ?? undefined)}>
              {t("flow.runs")}
            </Link>
            <Link className={styles.ghost} to={automationBoardPath(id)}>
              {t("automations.why.edit")}
            </Link>
          </div>
        </div>

        {error && (
          <div className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="flow-error">
            <strong>{missing ? t(run ? "flow.runMissing" : "flow.missingAutomation") : t("flow.loadFailed")}</strong>
            <span>
              {said(t, error)}
              {flow && at
                ? ` ${t("flow.showingAt", { time: formatTime(at, { hour: "2-digit", minute: "2-digit" }, siteLocale("GB")) })}`
                : ""}
            </span>
            <div className={styles.noticeRow}>
              {missing && run ? (
                <button type="button" className={styles.ghost} onClick={() => pick("")}>
                  {t("flow.showPlan")}
                </button>
              ) : (
                <button type="button" className={styles.ghost} onClick={reload}>
                  {t("automations.list.retry")}
                </button>
              )}
            </div>
          </div>
        )}
        {!flow && !error && (
          <p className={styles.lede} role="status">
            {t("flow.loading")}
          </p>
        )}

        {drawn && picture && (flow || ws.windows.length > 0) && (
          <>
            <div className={flowStyles.bar}>
              <label className={`${styles.field} ${flowStyles.runs}`}>
                <span className={styles.label}>{t("flow.show")}</span>
                <select className={styles.control} value={run ?? ""} onChange={(e) => pick(e.target.value)} data-testid="flow-run">
                  <option value="">{t("flow.planOption")}</option>
                  {runs.map((r) => (
                    <option key={r.id} value={r.id}>
                      {t("flow.runOption", {
                        when: whenWords(r.created_at, nowS),
                        outcome: outcomeWord(r.outcome, r.state).word,
                      })}
                    </option>
                  ))}
                </select>
              </label>
              <div className={styles.segs} role="group" aria-label={t("flow.view")}>
                <button type="button" className={styles.seg} aria-pressed={shown === "canvas"} onClick={() => setView("canvas")}>
                  {t("flow.viewCanvas")}
                </button>
                <button type="button" className={styles.seg} aria-pressed={shown === "list"} onClick={() => setView("list")}>
                  {t("flow.viewList")}
                </button>
              </div>
              {picture.steps > 0 && (
                <button type="button" className={styles.ghost} aria-expanded={!folded} onClick={() => setFolded(!folded)} data-testid="flow-fold">
                  {folded ? t("flow.unfold") : t("flow.fold")}
                </button>
              )}
            </div>
            {flow?.reason && (
              <div className={`${styles.notice} ${styles.noticeWarn}`} role="status" data-testid="flow-reason">
                <strong>{flow.steps.length ? t("flow.stepsIncomplete") : t("flow.stepsUnreadable")}</strong>
                <span>{flow.reason}</span>
              </div>
            )}
            {!mobile && ws.windows.map((w) => moved(w.actionKey))}
            {refused && full && (
              <div className={`${styles.notice} ${styles.noticeWarn} ${flowStyles.moved}`} role="alert" data-testid="flow-refused">
                <span>{t("flow.agent.refused", { count: ws.windows.length, n: String(ws.windows.length) })}</span>
                <Link className={styles.ghost} to={sessionPathFromKey(refused.key)!}>
                  {t("flow.agent.full")}
                </Link>
              </div>
            )}
            <div className={flowStyles.body} ref={body} data-loading={flow ? undefined : true} data-side={drawn.run || (shown === "canvas" && chosen) ? true : undefined}>
              <div className={flowStyles.view}>
                {(shown === "canvas" || (!mobile && ws.windows.length > 0)) && (
                  // Behind the list the canvas stays mounted while it holds windows.
                  <div className={flowStyles.canvasView} data-behind={shown === "canvas" ? undefined : true}>
                    <FlowCanvas
                      picture={picture}
                      picked={picked}
                      onPick={setPicked}
                      windows={{ ws, request, onSettled: settled, onSheet: setSheet, anchorOf }}
                    />
                  </div>
                )}
                {shown === "list" && flow && <FlowList picture={picture} onOpenAgent={openAgent} />}
              </div>
              {flow && <div className={flowStyles.side}>
                {shown === "canvas" &&
                  (chosen ? (
                    <section className={flowStyles.facts} aria-label={t("flow.selected")} data-testid="flow-facts">
                      <div className={flowStyles.factsHead}>
                        <KindWord kind={chosen.kind} />
                        <button type="button" className={buttons.icon} aria-label={t("flow.close")} onClick={() => setPicked(null)}>
                          ×
                        </button>
                      </div>
                      <h2 className={flowStyles.rowTitle}>{chosen.title}</h2>
                      <FlowFacts node={chosen} onOpenAgent={openAgent} />
                    </section>
                  ) : (
                    <p className={flowStyles.detail}>{t("flow.pick")}</p>
                  ))}
                {flow.run && <FlowHistory flow={flow} onShow={show} />}
              </div>}
            </div>
          </>
        )}
        {sheet && <AgentSheet key={sheet.key} agent={sheet} openerRef={opener} onClose={closeSheet} note={moved(sheet.key)} />}
      </div>
    </div>
  );
}
