/** One automation edited on its own flow (#3033): what starts it and what it does. The same parts,
 *  fields and Save as a playbook's canvas; the steps behind a playbook run stay the playbook's. */
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { Link, useBlocker, useLocation, useNavigate } from "react-router-dom";

import { api } from "../../lib/api";
import {
  actionIdOf,
  actionLabel,
  bodyFromForm,
  formFromAutomation,
  formProblems,
  formTrigger,
  type EditorForm,
} from "../../lib/automations";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  AUTOMATIONS_PATH,
  WEBHOOK_NEW_PATH,
  automationBoardPath,
  automationEditPath,
  automationFlowPath,
  playbookEditPath,
} from "../../lib/routes";
import { typingIn } from "../../lib/typingIn";
import { useIsMobile } from "../../lib/useIsMobile";
import type { Automation } from "../../types/automations";
import type { AutomationFlow } from "../../types/automationFlow";
import type { ChangesResult, SaveRequest } from "../../types/flowChanges";
import type { FlowNode } from "../../types/flowNodes";
import { AutomationFields } from "../automations/AutomationFields";
import { StateWord } from "../automations/AutomationBits";
import { errorSaid } from "../automations/errorSaid";
import { useAutomationList } from "../automations/useAutomationList";
import { useEnableFlow } from "../automations/useEnableFlow";
import { useWorkspace } from "../overview/useWorkspace";
import { PlaybookDialog } from "../playbooks/PlaybookDialog";
import { TextField } from "../playbooks/PlaybookStepEditor";
import side from "../playbooks/playbookEditor.module.css";
import { usePlaybookRead } from "../playbooks/usePlaybooks";
import buttons from "../ui/actionButton.module.css";
import { AddPartSheet } from "./AddPart";
import { ChangesDialog } from "./ChangesDialog";
import { FlowCanvas } from "./FlowCanvas";
import { FlowList } from "./FlowList";
import { ACTION, projectFlow, START } from "./flowProjection";
import { NodePalette } from "./NodePalette";
import { PART_MIME, isPartDrag } from "./partDrag";
import { isStartPart, whenOf, withActionPart, withStartPart } from "./startEdits";
import { useAutomationFlow } from "./useAutomationFlow";
import { useCanvasSave, type PendingSave } from "./useCanvasSave";

const HISTORY_MAX = 100;
interface History {
  past: EditorForm[];
  present: EditorForm;
  future: EditorForm[];
  merge: unknown;
}
type Act =
  | { type: "commit"; form: EditorForm; merge?: unknown }
  /** Something the last change brought with it, such as a team that was read after it. */
  | { type: "amend"; form: EditorForm }
  | { type: "undo" | "redo" | "settle" }
  | { type: "start"; form: EditorForm };
const fresh = (form: EditorForm): History => ({ past: [], present: form, future: [], merge: null });
function reduce(h: History, a: Act): History {
  switch (a.type) {
    case "commit": {
      const merge = a.merge ?? null;
      const joins = merge !== null && merge === h.merge;
      return {
        past: joins ? h.past : [...h.past, h.present].slice(-HISTORY_MAX),
        present: a.form,
        future: [],
        merge,
      };
    }
    case "amend":
      return { ...h, present: a.form };
    case "undo":
      return h.past.length
        ? { past: h.past.slice(0, -1), present: h.past.at(-1)!, future: [h.present, ...h.future], merge: null }
        : h;
    case "redo":
      return h.future.length
        ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1), merge: null }
        : h;
    case "settle":
      return h.merge === null ? h : { ...h, merge: null };
    case "start":
      return fresh(a.form);
  }
}

/** A draft left for a new webhook, by automation. In memory only. Taken once. */
interface Kept {
  history: History;
  saved: Automation;
  /** A save that got no answer: it is finished before anything else is saved. */
  pending: PendingSave | null;
  webhook: boolean;
}
const keptForms = new Map<string, Kept>();
function takenUp({ history, webhook }: Kept, state: unknown): History {
  const id = (state as { webhookPick?: { id?: unknown } } | null)?.webhookPick?.id;
  return webhook && typeof id === "string" && id
    ? reduce(history, { type: "commit", form: { ...history.present, triggerKind: "webhook", webhookId: id } })
    : history;
}

/** The saved picture with what the form says instead. Steps are shown while they are still the ones
 *  a run would do. */
function pictureFlow(flow: AutomationFlow, form: EditorForm, base: EditorForm, hook: string): AutomationFlow {
  const same = (keys: (keyof EditorForm)[]) => keys.every((k) => form[k] === base[k]);
  const trigger = formTrigger(form);
  const action = bodyFromForm(form).action;
  const keepsSteps = same(["actionKind", "projectId", "playFlow", "connector"]);
  const was = flow.automation;
  const id = actionIdOf(action);
  const hooks = was.blocks.filter((b) => b.kind === "webhook");
  const parts = was.blocks.filter((b) => b.kind !== "webhook");
  return {
    ...flow,
    run: null,
    source: "plan",
    automation: {
      ...was,
      trigger,
      action: keepsSteps
        ? was.action && { ...was.action, ...("start" in was.action ? { start: form.playStart } : {}) }
        : { ...action, id: id ?? null, label: actionLabel(id) },
      blocks: [
        ...(trigger.kind !== "webhook"
          ? []
          : same(["webhookId"])
            ? hooks
            : [{ kind: "webhook", id: form.webhookId, name: hook } as (typeof hooks)[number]]),
        ...(keepsSteps ? parts : []),
      ],
    },
    ...(keepsSteps ? {} : { steps: [], objectives: [], mission: null, reason: null }),
  };
}

export function AutomationBoard({ id }: { id: string }) {
  const t = useT();
  const location = useLocation();
  const list = useAutomationList();
  const read = useAutomationFlow(id, null);
  const [kept] = useState(() => keptForms.get(id));
  const [saved, setSaved] = useState<Automation | null>(kept?.saved ?? null);
  const [error, setError] = useState<Said>("");
  const load = useCallback(async () => {
    setError("");
    try {
      setSaved(await api.automation(id));
    } catch (e) {
      setError(errorSaid(e));
    }
  }, [id]);
  useEffect(() => {
    keptForms.delete(id);
    // The state lands after the await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!kept) void load();
  }, [id, kept, load]);
  const failed = error || (!read.flow && read.error) || (!list.list && list.error);
  return (
    <main className={side.editor} data-testid="automation-board">
      {failed && (
        <div role="alert" className={side.error}>
          {said(t, failed)}
          <button
            type="button"
            className={buttons.ghost}
            onClick={() => {
              void load();
              read.reload();
              list.reload();
            }}
          >
            {t("playbookEditor.page.retry")}
          </button>
        </div>
      )}
      {saved && read.flow && list.list ? (
        <Board
          saved={saved}
          flow={read.flow}
          list={list}
          kept={kept && takenUp(kept, location.state)}
          pending={kept?.pending ?? null}
          onSaved={(a) => {
            setSaved(a);
            read.reload();
          }}
        />
      ) : (
        !failed && <p role="status">{t("flow.loading")}</p>
      )}
    </main>
  );
}

interface BoardProps {
  saved: Automation;
  flow: AutomationFlow;
  list: ReturnType<typeof useAutomationList>;
  kept: History | undefined;
  pending: PendingSave | null;
  onSaved: (a: Automation) => void;
}
function Board({ saved, flow, list, kept, pending, onSaved }: BoardProps) {
  const t = useT();
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const { id } = saved;
  const tz = list.list!.limits.timezone || "UTC";
  const base = useMemo(() => formFromAutomation(saved, tz), [saved, tz]);
  const [history, dispatch] = useReducer(reduce, null, () => kept ?? fresh(base));
  const form = history.present;
  const dirty = JSON.stringify(form) !== JSON.stringify(base);
  const [picked, setPicked] = useState<string | null>(START);
  const [view, setView] = useState<"canvas" | "list" | null>(null);
  const shown = view ?? (mobile ? "list" : "canvas");
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<Said>(kept ? keep("canvas.notice.draftBack") : "");
  const [error, setError] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  const [theirs, setTheirs] = useState<Automation | null>(null);
  const allowLeave = useRef(false);
  const adder = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const parts = usePlaybookRead(useCallback(() => api.flowNodes(), []));
  const { data: partsData, reload: rereadParts } = parts;
  const partsFailed = !!parts.error;
  const catalog = useMemo(
    () => ({ data: partsData, failed: partsFailed, reload: () => void rereadParts() }),
    [partsData, partsFailed, rereadParts],
  );
  const ws = useWorkspace({ stored: false });
  const windows = useMemo(
    () => ({ ws, request: null, onSettled: () => {}, onSheet: () => {}, anchorOf: () => null }),
    [ws],
  );
  const hook = form.triggerKind === "webhook" ? whenOf(formTrigger(form), partsData) : "";
  const picture = useMemo(() => {
    const out = projectFlow(pictureFlow(flow, form, base, hook), false, t);
    return hook ? { ...out, nodes: out.nodes.map((n) => (n.id === START ? { ...n, detail: hook } : n)) } : out;
  }, [flow, form, base, hook, t]);
  const playbook = form.playFlow === base.playFlow && flow.automation.blocks.find((b) => b.kind === "playbook");

  function put(next: EditorForm) {
    dispatch({ type: "commit", form: next, merge: typingIn() });
    setNotice("");
    setError("");
  }
  function pick(node: string) {
    setPicked(node);
    if (mobile)
      requestAnimationFrame(() => {
        panel.current?.querySelector("h2")?.focus({ preventScroll: true });
        panel.current?.scrollIntoView({ block: "start" });
      });
  }
  /** Another start or action takes the place of the one there is; Undo brings it back. */
  function place(part: FlowNode) {
    setAdding(false);
    if (part.reason) return;
    const starts = isStartPart(part);
    const next = starts ? withStartPart(form, part) : withActionPart(form, part);
    put(next);
    setNotice(
      keep(
        starts
          ? next.actionKind === form.actionKind
            ? "canvas.notice.startReplaced"
            : "canvas.notice.actionToo"
          : next.triggerKind === form.triggerKind
            ? "canvas.notice.actionReplaced"
            : "canvas.notice.startToo",
      ),
    );
    pick(starts ? START : ACTION);
  }
  function step(type: "undo" | "redo") {
    dispatch({ type });
    setNotice("");
    setError("");
  }
  function shortcut(e: KeyboardEvent) {
    const el = e.target as HTMLElement;
    if (busy || !(e.ctrlKey || e.metaKey) || el.closest('input:not([type="checkbox"]),textarea,select,dialog')) return;
    const key = e.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    e.preventDefault();
    step(key === "y" || e.shiftKey ? "redo" : "undo");
  }
  function drop(e: DragEvent) {
    const part = partsData?.nodes.find((n) => n.type === e.dataTransfer.getData(PART_MIME));
    if (!part) return;
    e.preventDefault();
    place(part);
  }
  function takeOver(a: Automation) {
    onSaved(a);
    setTheirs(null);
    dispatch({ type: "start", form: formFromAutomation(a, tz) });
  }

  const enable = useEnableFlow(
    useCallback((a: Automation | null) => a && onSaved(a), [onSaved]),
  );
  async function turnOff() {
    setBusy(true);
    try {
      takeOver(await api.automationVerb(id, "disable"));
    } catch (e) {
      setError(errorSaid(e));
    } finally {
      setBusy(false);
    }
  }
  const canvasSave = useCanvasSave(async (result: ChangesResult, request: SaveRequest) => {
    const item = result.items[0];
    if (!result.saved) return false;
    const now = await api.automation(id);
    const [sent] = request.automations;
    // What was edited since it was sent stays, over what is saved now.
    if (sent.op === "change" && JSON.stringify(sent.config) === JSON.stringify(bodyFromForm(form))) takeOver(now);
    else onSaved(now);
    setNotice(keep("canvas.notice.saved"));
    return !item?.destination_secret;
  }, pending);
  // A save without an answer may have changed the automation, even when the form is set back.
  const open = dirty || !!canvasSave.pending;
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      !allowLeave.current &&
      (open || busy) &&
      currentLocation.pathname + currentLocation.search !== nextLocation.pathname + nextLocation.search,
  );
  useEffect(() => {
    const before = (e: BeforeUnloadEvent) => {
      if (allowLeave.current || !open) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", before);
    return () => window.removeEventListener("beforeunload", before);
  }, [open]);

  async function closeSave() {
    const at = canvasSave.phase;
    const items = at?.at === "review" ? at.review.items : at?.at === "result" ? at.result.items : [];
    canvasSave.close();
    if (canvasSave.pending) setNotice(keep("canvas.lost.later"));
    if (!items.some((i) => i.state === "changed")) return;
    try {
      setTheirs(await api.automation(id));
    } catch (e) {
      setError(errorSaid(e));
    }
  }
  async function save() {
    if (canvasSave.pending) return canvasSave.resume();
    const why = formProblems(form)[0];
    if (why) {
      setNotice("");
      setError(keep("canvas.unfinished.only", { name: form.name || t("canvas.start.unnamed"), why }));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await canvasSave.open(
        { playbook: null, automations: [{ op: "change", id, revision: saved.revision, config: bodyFromForm(form) }] },
        [],
      );
    } catch (e) {
      setError(errorSaid(e));
    } finally {
      setBusy(false);
    }
  }
  function newWebhook() {
    keptForms.set(id, { history, saved, pending: canvasSave.pending, webhook: true });
    allowLeave.current = true;
    navigate(WEBHOOK_NEW_PATH, { state: { webhookHandoff: { returnTo: automationBoardPath(id), draft: form } } });
  }
  const part = picked === START ? "when" : picked === ACTION ? "what" : null;
  return (
    <div onKeyDown={shortcut} className={side.board}>
      <div className={side.toolbar}>
        <div>
          <Link to={AUTOMATIONS_PATH}>{t("automations.list.title")}</Link>
          <h1>{t("canvas.board.title")}</h1>
          <p>
            <strong>{saved.name} · </strong>
            {open ? t("canvas.board.unsaved") : <StateWord state={saved.state} />}
          </p>
        </div>
        <div className={side.actions}>
          <button type="button" className={buttons.ghost} disabled={busy || !history.past.length} onClick={() => step("undo")}>
            {t("builder.undo")}
          </button>
          <button type="button" className={buttons.ghost} disabled={busy || !history.future.length} onClick={() => step("redo")}>
            {t("builder.redo")}
          </button>
          {saved.enabled && !saved.needs_reapproval ? (
            <button type="button" className={buttons.ghost} disabled={busy || open} onClick={() => void turnOff()}>
              {t("automations.row.turnOff")}
            </button>
          ) : (
            <button
              type="button"
              className={buttons.ghost}
              disabled={busy || open}
              title={open ? t("automations.editor.saveFirst") : undefined}
              onClick={() => enable.open(saved)}
            >
              {saved.needs_reapproval ? t("automations.row.approve") : t("automations.row.enable")}
            </button>
          )}
          <Link className={buttons.ghost} to={automationFlowPath(id)}>
            {t("canvas.board.done")}
          </Link>
          <button type="button" className={buttons.primary} disabled={busy || !open || !!theirs} onClick={() => void save()}>
            {busy ? t("playbookEditor.toolbar.working") : t("canvas.board.save")}
          </button>
        </div>
      </div>
      {notice && <p role="status">{said(t, notice)}</p>}
      {error && (
        <div role="alert" className={side.error}>
          {said(t, error)}
        </div>
      )}
      {theirs && (
        <div role="alert" className={side.conflict} data-testid="board-stale">
          <p>{t("canvas.board.stale")}</p>
          <div className={side.actions}>
            <button type="button" className={buttons.ghost} onClick={() => takeOver(theirs)}>
              {t("canvas.start.takeTheirs")}
            </button>
            <button
              type="button"
              className={buttons.ghost}
              onClick={() => {
                onSaved(theirs);
                setTheirs(null);
              }}
            >
              {t("canvas.start.keepMine")}
            </button>
          </div>
        </div>
      )}
      <fieldset
        disabled={busy}
        className={side.body}
        onBlurCapture={() => dispatch({ type: "settle" })}
      >
        <div className={side.workspace}>
          <aside className={side.parts} aria-label={t("builder.parts")}>
            <NodePalette parts={catalog} use="automation" drag onPick={place} />
          </aside>
          <section className={side.graph} aria-label={t("flow.canvas")}>
            <div className={side.actions}>
              <button type="button" className={buttons.ghost} onClick={() => setView(shown === "list" ? "canvas" : "list")}>
                {shown === "list" ? t("builder.view.canvas") : t("builder.view.list")}
              </button>
              <button ref={adder} type="button" className={`${buttons.primary} ${side.boardAdd}`} onClick={() => setAdding(true)}>
                {t("canvas.board.replace")}
              </button>
            </div>
            <div
              className={side.stage}
              onDragOver={(e) => {
                if (!isPartDrag(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
              }}
              onDrop={drop}
            >
              {shown === "canvas" ? (
                <FlowCanvas picture={picture} picked={picked} onPick={pick} windows={windows} fill />
              ) : (
                <FlowList picture={picture} onOpenAgent={() => {}} onEdit={pick} />
              )}
            </div>
          </section>
          <section ref={panel} className={side.inspector} aria-label={t("flow.selected")} data-testid="board-panel">
            <h2 tabIndex={-1}>
              {part === "what" ? t("canvas.group.actions") : part ? t("canvas.group.starts") : t("flow.kind.mission")}
            </h2>
            {part ? (
              <>
                {part === "what" && <p className={side.hint}>{actionLabel(form.actionKind)}</p>}
                <TextField label={t("canvas.start.name")} value={form.name} onChange={(name) => put({ ...form, name })} />
                <AutomationFields
                  key={part}
                  list={list}
                  form={form}
                  onForm={put}
                  onAmend={(next) => dispatch({ type: "amend", form: next })}
                  saved={saved}
                  part={part}
                  onNewWebhook={newWebhook}
                />
              </>
            ) : (
              <>
                <p>{t("canvas.board.steps")}</p>
                {playbook && !playbook.missing && (
                  <Link className={buttons.ghost} to={playbookEditPath(playbook.id)}>
                    {t("canvas.board.openPlaybook", { name: playbook.name })}
                  </Link>
                )}
              </>
            )}
            <p className={side.hint}>
              <Link to={automationEditPath(id)}>{t("canvas.board.wizard")}</Link>
            </p>
          </section>
        </div>
      </fieldset>
      {adding && (
        <AddPartSheet
          title={t("canvas.board.replace")}
          parts={catalog}
          use="automation"
          openerRef={adder}
          onPick={place}
          onClose={() => setAdding(false)}
        />
      )}
      {enable.dialog}
      <ChangesDialog save={{ ...canvasSave, close: () => void closeSave() }} word="automation" />
      {blocker.state === "blocked" && (
        <PlaybookDialog
          tag={t("playbookEditor.leave.tag")}
          title={t("canvas.board.leave")}
          confirmLabel={t("playbookEditor.leave.confirm")}
          busy={busy}
          danger
          onCancel={() => blocker.reset()}
          onConfirm={() => blocker.proceed()}
        >
          <p>{t("playbookEditor.leave.body")}</p>
        </PlaybookDialog>
      )}
    </div>
  );
}
