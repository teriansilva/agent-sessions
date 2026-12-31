/** One bundle draft, explicit workflow/step Properties, and revision-fenced recovery (#1392). */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  Link,
  useBlocker,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import { ApiError, api } from "../lib/api";
import { PLAYBOOKS_PATH, playbookEditPath } from "../lib/routes";
import { useAskPanel } from "../components/ask/askPanel";
import { PlaybookValidation } from "../components/playbooks/playbookValidation";
import { PlaybookDialog } from "../components/playbooks/PlaybookDialog";
import {
  PlaybookStepEditor,
  TextField,
  Choice,
} from "../components/playbooks/PlaybookStepEditor";
import { PlaybookVariables } from "../components/playbooks/PlaybookVariables";
import {
  KeptError,
  errorSaid,
  usePlaybookRead,
} from "../components/playbooks/usePlaybooks";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  MANIFEST,
  ROLE_FORMAT,
  differences,
  draftFiles,
  flowId,
  flowPath,
  freshId,
  fromDetail,
  newDraft,
  same,
  upgradeSteps,
  upgradeToRoles,
  withStep,
} from "../components/playbooks/playbookDraft";
import type {
  AuthoringSchema,
  Draft,
  Flow,
  Manifest,
  Step,
} from "../components/playbooks/playbookDraft";
import type { PlaybookDetail, PlaybookWriteResult } from "../types/playbooks";
import buttons from "../components/ui/actionButton.module.css";
import styles from "../components/playbooks/playbookEditor.module.css";
import { PlaybookFlowCanvas } from "../components/playbooks/PlaybookFlowCanvas";
import { PlaybookStepList } from "../components/playbooks/PlaybookStepList";
import { UpgradeRoles } from "../components/playbooks/PlaybookRole";
import { NodePalette } from "../components/flow/NodePalette";
import { AddPartMenu, AddPartSheet } from "../components/flow/AddPart";
import { flowPaths, historyReducer, startHistory, type History } from "../components/playbooks/boardHistory";
import {
  copySteps,
  free,
  pasteSteps,
  placeAfter,
  placeSteps,
  removeSteps,
  stepFromPart,
  type Clip,
  type Lost,
} from "../components/playbooks/stepOps";
import { useFlowLayouts } from "../components/playbooks/useFlowLayouts";
import { isNote } from "../components/playbooks/playbookGraph";
import { useIsMobile } from "../lib/useIsMobile";
import type { FlowNode, Positions } from "../types/flowNodes";

/** A notice a save hands to the page it navigates to: a kept message (#2614), or text from an
 *  older tab's history entry. */
function savedNoticeOf(state: unknown): Said {
  const v = (state as { savedNotice?: unknown } | null)?.savedNotice;
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string")
    return v as Said;
  return "";
}

/** The history of a draft that was just saved under a new id: its editor starts anew there, and
 *  saving must not clear Undo or lose where the steps lie. Taken once. */
const carried = new Map<string, History>();

/** The text field being typed in, whose changes are one state. */
function typingIn(): Element | null {
  const el = document.activeElement;
  if (el instanceof HTMLTextAreaElement) return el;
  return el instanceof HTMLInputElement && !["checkbox", "radio"].includes(el.type) ? el : null;
}

export default function PlaybookEditor() {
  const t = useT();
  const { playbookId } = useParams();
  const schema = usePlaybookRead(
    useCallback(() => api.playbookAuthoring(), []),
  );
  const detail = usePlaybookRead(
    useCallback(
      () => (playbookId ? api.playbook(playbookId) : Promise.resolve(null)),
      [playbookId],
    ),
  );
  return (
    <main className={styles.editor} data-testid="playbook-editor">
      {(schema.error || detail.error) && (
        <div role="alert" className={styles.error}>
          {schema.error || detail.error}
          <button
            className={buttons.ghost}
            onClick={() => {
              void schema.reload();
              void detail.reload();
            }}
          >
            {t("playbookEditor.page.retry")}
          </button>
        </div>
      )}
      {!schema.data || (playbookId && detail.data?.id !== playbookId) ? (
        <p role="status">{t("playbookEditor.page.loading")}</p>
      ) : playbookId && (!detail.data?.editable || !detail.data.ok) ? (
        <>
          <h1>{t("playbookEditor.page.notEditable")}</h1>
          <p>{t("playbookEditor.page.duplicateFirst")}</p>
          <Link to={PLAYBOOKS_PATH}>{t("playbooks.detail.all")}</Link>
        </>
      ) : (
        <Editor
          key={playbookId ?? "new"}
          original={detail.data ?? undefined}
          schema={schema.data}
        />
      )}
    </main>
  );
}
function Editor({
  original,
  schema,
}: {
  original?: PlaybookDetail;
  schema: AuthoringSchema;
}) {
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  const ask = useAskPanel();
  const [baseline, setBaseline] = useState<Draft>(() =>
    original ? fromDetail(original) : newDraft(),
  );
  const [history, dispatch] = useReducer(historyReducer, null, () => {
    const from = original && carried.get(original.id);
    const draft = structuredClone(baseline);
    return from
      ? historyReducer(from, { type: "adopt", draft, keep: true })
      : startHistory(draft, !!original);
  });
  useEffect(() => {
    if (original) carried.delete(original.id);
  }, [original]);
  const { draft, layouts } = history.present;
  const path = history.path;
  const [revision, setRevision] = useState(original?.revision ?? null);
  const [selection, setSelection] = useState<string[]>([]);
  /** The one selected step's properties are shown. */
  const [open, setOpen] = useState(false);
  const mobile = useIsMobile();
  const [view, setView] = useState<"canvas" | "list">("canvas");
  const [details, setDetails] = useState(!original);
  const [upgrading, setUpgrading] = useState(false);
  const [adding, setAdding] = useState<{
    after?: string;
    at?: [number, number];
    point?: { left: number; top: number; maxHeight: number };
  } | null>(null);
  const [clip, setClip] = useState<Clip | null>(null);
  const [note, setNote] = useState<{ text: Said; lost?: Lost[] } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [loads, setLoads] = useState(0);
  const parts = usePlaybookRead(useCallback(() => api.flowNodes(), []));
  const workspace = useRef<HTMLDivElement>(null);
  const lastNode = useRef("");
  const [selectionEpoch, setSelectionEpoch] = useState(0);
  const [focusRequest, setFocusRequest] = useState<{
    target: "graph" | "workflow" | "step";
  } | null>(null);
  useLayoutEffect(() => {
    if (!focusRequest) return;
    const node =
      focusRequest.target === "graph" && lastNode.current
        ? workspace.current?.querySelector<HTMLElement>(
            `.react-flow__node[data-id="${CSS.escape(lastNode.current)}"]`,
          )
        : null;
    const selector =
      focusRequest.target === "step"
        ? '[data-panel="step"] h2'
        : focusRequest.target === "workflow"
          ? '[data-panel="workflow"] h2'
          : '[data-panel="graph"] h2';
    const heading = workspace.current?.querySelector<HTMLElement>(selector);
    const visible = (el: HTMLElement) =>
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== "hidden";
    const focus = (el?: HTMLElement | null) => {
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: "nearest" });
    };
    if (node && visible(node)) {
      focus(node);
      return;
    }
    focus(heading);
    if (!node) return;
    // A step added while the mobile chart was hidden needs its first measurement.
    // Keep focus on the chart heading until ready, without stealing a later Tab/click.
    const observer = new MutationObserver(() => {
      if (window.document.activeElement !== heading) {
        observer.disconnect();
        return;
      }
      if (visible(node)) {
        focus(node);
        observer.disconnect();
      }
    });
    observer.observe(node, { attributes: true, attributeFilter: ["style"] });
    return () => observer.disconnect();
  }, [focusRequest]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const allowLeave = useRef(false);
  const [error, setError] = useState<Said>("");
  const [errorField, setErrorField] = useState("");
  const [notice, setNotice] = useState<Said>(() => savedNoticeOf(location.state));
  const [conflict, setConflict] = useState(false);
  const [compared, setCompared] = useState<PlaybookDetail | null>(null);
  const [remove, setRemove] = useState<{
    title: Said;
    apply: () => void;
  } | null>(null);
  const [reverting, setReverting] = useState(false);
  // #1654: only a book upgraded from a retained format ≤4 copy can revert (the server says).
  const [revertible, setRevertible] = useState(!!original?.revertible);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  // `files` belong to the loaded revision and never change here.
  const dirty = !same(
    [draft.documents, draft.readme],
    [baseline.documents, baseline.readme],
  );
  const onLoaded = useCallback((path: string, positions: Positions) => {
    dispatch({ type: "seed", path, positions });
    if (Object.keys(positions).length) setLoads((n) => n + 1);
  }, []);
  const layout = useFlowLayouts({
    playbookId: original?.id,
    saved: baseline,
    draft,
    layouts,
    path,
    onLoaded,
  });
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      !allowLeave.current &&
      (dirty || busyRef.current) &&
      currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    const before = (e: BeforeUnloadEvent) => {
      if (!allowLeave.current && (dirty || busyRef.current)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", before);
    return () => window.removeEventListener("beforeunload", before);
  }, [dirty]);
  const manifest = draft.documents[MANIFEST] as Manifest;
  const paths = flowPaths(draft);
  const flow = draft.documents[path] as Flow | undefined;
  const steps = flow?.steps ?? [];
  const chosen = selection.filter((id) => steps.some((s) => s.id === id));
  const selectedStep =
    open && chosen.length === 1 ? steps.find((s) => s.id === chosen[0]) : undefined;
  const title = (id?: string) => steps.find((s) => s.id === id)?.title ?? "";
  /** The step a part goes after: the one selected, unless nothing can follow it. */
  const source =
    chosen.length === 1 && !isNote(steps.find((s) => s.id === chosen[0])!) ? chosen[0] : undefined;

  function edit(next: Draft, at?: { path?: string; layouts?: Record<string, Positions> }) {
    dispatch({ type: "commit", draft: next, merge: typingIn(), ...at });
    setNotice("");
    setError("");
    setErrorField("");
    setNote(null);
  }
  function show(ids: string[], openIt = true) {
    setSelectionEpoch((epoch) => epoch + 1);
    if (ids.length === 1) lastNode.current = ids[0];
    setSelection(ids);
    setOpen(openIt);
    if (ids.length) {
      setUpgrading(false);
      setDetails(false);
    }
  }
  function selectWorkflow(focus?: "graph" | "workflow") {
    show([]);
    setUpgrading(false);
    if (focus) setFocusRequest({ target: focus });
  }
  function selectStep(id: string) {
    show([id]);
    setFocusRequest({ target: "step" });
  }
  function viewWorkflow(next: string) {
    dispatch({ type: "view", path: next });
    show([]);
    lastNode.current = "";
  }

  /* ---- the builder's commands (#3013) ---- */

  /** Focus never falls off the canvas, or the next shortcut would go nowhere. */
  function keepFocus() {
    requestAnimationFrame(() => {
      const el = window.document.activeElement;
      if (!el || el === window.document.body) stage.current?.focus({ preventScroll: true });
    });
  }
  function change(next: Step[], positions?: Positions) {
    if (!flow) return;
    edit(
      { ...draft, documents: { ...draft.documents, [path]: { ...flow, steps: next } } },
      positions && { layouts: { ...layouts, [path]: positions } },
    );
  }
  const placed = () => placeSteps(steps, layouts[path]);
  function move(positions: Positions, merge?: string) {
    // The read failed, so an undo has nothing to go back to but automatic places.
    if (layout.loadFailed) dispatch({ type: "seed", path, positions: {} });
    dispatch({ type: "commit", layouts: { ...layouts, [path]: positions }, merge });
  }
  function fits(more: number) {
    if (steps.length + more <= schema.limits.steps) return true;
    setNote({ text: keep("builder.notice.limit", { max: String(schema.limits.steps) }) });
    return false;
  }
  function addPart(part: FlowNode, where: { after?: string; at?: [number, number] } = {}) {
    setAdding(null);
    if (!flow || !part.step || part.step.reason) return;
    if (part.step.actor.kind === "agent" && flow.format < ROLE_FORMAT) {
      show([]);
      setUpgrading(true);
      setFocusRequest({ target: "workflow" });
      return;
    }
    if (!fits(1)) return;
    const step = stepFromPart(part);
    if (where.after) step.after = [where.after];
    const next = [...steps];
    next.splice(where.after ? steps.findIndex((s) => s.id === where.after) + 1 : steps.length, 0, step);
    // Nothing placed by hand yet: the automatic layout has a place for it.
    const byHand = where.at || Object.keys(layouts[path] ?? {}).length > 0;
    const at = placed();
    change(next, byHand ? { ...at, [step.id]: where.at ? free(where.at, Object.values(at)) : placeAfter(at, where.after) } : undefined);
    if (mobile) selectStep(step.id);
    else {
      show([step.id]);
      keepFocus();
    }
    setNote({ text: keep("builder.notice.added", { title: step.title }) });
  }
  function copy(ids: string[]) {
    if (!ids.length) return;
    setClip(copySteps(steps, ids, placed()));
    setNote({ text: keep("builder.notice.copied", { count: ids.length, n: String(ids.length) }) });
  }
  function paste(from: Clip | null) {
    if (!flow || !from || !fits(from.steps.length)) return;
    const out = pasteSteps(steps, placed(), from);
    change(out.steps, out.positions);
    show(out.ids, !mobile);
    const n = out.ids.length;
    setNote({
      text: out.lost.length
        ? keep("builder.lost.copy")
        : keep("builder.notice.pasted", { count: n, n: String(n) }),
      lost: out.lost,
    });
    keepFocus();
  }
  function removeAll(ids: string[]) {
    if (!ids.length) return;
    const out = removeSteps(steps, ids);
    change(out.steps);
    lastNode.current = "";
    show([]);
    if (mobile) setFocusRequest({ target: "graph" });
    setNote({
      text: out.lost.length
        ? keep("builder.lost.remove")
        : keep("builder.notice.removed", { count: ids.length, n: String(ids.length) }),
      lost: out.lost,
    });
    keepFocus();
  }
  function step(type: "undo" | "redo") {
    dispatch({ type });
    setNote(null);
    setNotice("");
    setError("");
    setErrorField("");
    keepFocus();
  }
  function shortcut(e: KeyboardEvent) {
    const target = e.target as HTMLElement;
    if (busy || target.closest('input:not([type="checkbox"]),textarea,select,[role=dialog]')) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    const focused = target.closest<HTMLElement>(".react-flow__node")?.dataset.id;
    const ids = chosen.length ? chosen : focused ? [focused] : [];
    const run = !mod
      ? (key === "delete" || key === "backspace") && ids.length
        ? () => removeAll(ids)
        : null
      : key === "z"
        ? () => step(e.shiftKey ? "redo" : "undo")
        : key === "y"
          ? () => step("redo")
          : key === "c" && ids.length && !window.getSelection()?.toString()
            ? () => copy(ids)
            : key === "v" && clip
              ? () => paste(clip)
              : key === "d" && ids.length
                ? () => paste(copySteps(steps, ids, placed()))
                : null;
    if (!run) return;
    e.preventDefault();
    run();
  }
  /** Opens the parts beside a point of the page, or as a sheet on a phone. */
  function askFor(where: { after?: string; at?: [number, number] }, x: number, y: number) {
    const box = stage.current!.getBoundingClientRect();
    const top = Math.max(8, Math.min(y - box.top, box.height - 340));
    setAdding({
      ...where,
      point: {
        left: Math.max(8, Math.min(x - box.left, box.width - 296)),
        top,
        maxHeight: box.height - top - 8,
      },
    });
  }
  function askBeside(after: string | undefined, el: HTMLElement) {
    opener.current = el;
    const box = el.getBoundingClientRect();
    askFor({ after }, box.left, box.bottom + 4);
  }
  function document(path: string, doc: Draft["documents"][string]) {
    edit({ ...draft, documents: { ...draft.documents, [path]: doc } }, { path: path === MANIFEST ? undefined : path });
  }
  function identity(key: keyof Manifest["identity"], value: string) {
    document(MANIFEST, {
      ...manifest,
      identity: { ...manifest.identity, [key]: value },
    });
  }
  function report(e: unknown) {
    setError(errorSaid(e));
    const record =
      e instanceof ApiError
        ? (e.record as { field?: unknown } | undefined)
        : undefined;
    setErrorField(typeof record?.field === "string" ? record.field : "");
    // A create-ID collision has no loaded revision to compare. Keep ordinary save
    // available so the operator can choose a free ID without losing the draft.
    if (original && e instanceof ApiError && e.status === 409) {
      setConflict(true);
      setCompared(null);
    }
  }
  /** The server's copy. After a save (`keep`) the history stays; another revision has none. */
  function adopt(pb: PlaybookDetail, keep: boolean) {
    const next = fromDetail(pb);
    dispatch({ type: "adopt", draft: next, keep });
    setBaseline(next);
    setRevision(pb.revision);
    setRevertible(!!pb.revertible);
    setConflict(false);
    setCompared(null);
    setError("");
    setErrorField("");
    setNote(null);
    setUpgrading(false);
    show([]);
    lastNode.current = "";
  }
  async function save(copy = false) {
    if (busyRef.current || (!copy && conflict && !compared)) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setErrorField("");
    try {
      const files = draftFiles(draft, baseline);
      const pb = copy
        ? await api.copyPlaybookDraft(files)
        : original
          ? await api.savePlaybook(
              original.id,
              compared?.revision ?? revision!,
              files,
            )
          : await api.createPlaybook(files);
      if (!live.current) return;
      // Its new page starts from here; its layouts are saved there.
      if (copy || !original) carried.set(pb.id, history);
      else adopt(pb, true);
      const result: PlaybookWriteResult = pb;
      const warning =
        result.durable === false || result.recovery_durable === false;
      const savedNotice = warning
        ? keep("playbookEditor.notice.savedNotDurable")
        : keep("playbookEditor.notice.saved");
      setNotice(savedNotice);
      if (copy || !original) {
        allowLeave.current = true;
        navigate(playbookEditPath(pb.id), {
          replace: true,
          state: { savedNotice },
        });
      }
    } catch (e) {
      if (live.current) report(e);
    } finally {
      busyRef.current = false;
      if (live.current) setBusy(false);
    }
  }
  /** #1654: restore the retained format ≤4 copy; the format 5 tree is itself retained. */
  async function revertFormat() {
    if (!original || busyRef.current || !revision) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const pb = await api.revertPlaybookFormat(original.id, revision);
      if (!live.current) return;
      adopt(pb, false);
      // Hermes 6958: promise the recovery copy only when the server confirmed it.
      setNotice(
        pb.durable === false || pb.recovery_durable === false
          ? keep("playbookEditor.notice.revertedNotDurable")
          : keep("playbookEditor.notice.reverted"),
      );
    } catch (e) {
      if (live.current) report(e);
    } finally {
      busyRef.current = false;
      if (live.current) setBusy(false);
    }
  }
  async function current(discard: boolean) {
    if (!original || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const pb = await api.playbook(original.id);
      if (!live.current) return;
      if (!pb.ok || !pb.editable || !pb.revision)
        throw new KeptError(keep("playbookEditor.notice.currentNotEditable"));
      if (discard) {
        adopt(pb, false);
        setNotice(keep("playbookEditor.notice.loadedCurrent"));
      } else {
        setCompared(pb);
        setError("");
      }
    } catch (e) {
      if (live.current) report(e);
    } finally {
      busyRef.current = false;
      if (live.current) setBusy(false);
    }
  }
  function showErrorField() {
    const match = errorField.match(/steps\[(\d+)\]/);
    const errorPath = paths.find((p) => said(t, error).includes(p));
    if (errorPath) dispatch({ type: "view", path: errorPath });
    show([]);
    setUpgrading(false);
    setDetails(errorField.startsWith("identity"));
    if (match) {
      const f = draft.documents[errorPath ?? path] as Flow;
      const step = f?.steps[Number(match[1])];
      if (step) {
        show([step.id]);
      }
    }
    requestAnimationFrame(() => {
      const field = [
        ...window.document.querySelectorAll<HTMLElement>("[data-field]"),
      ].find((el) => errorField.endsWith(el.dataset.field ?? "!"));
      if (field) {
        for (
          let parent = field.parentElement;
          parent;
          parent = parent.parentElement
        )
          if (parent instanceof HTMLDetailsElement) parent.open = true;
        field.focus();
        field.scrollIntoView({ block: "center" });
      }
    });
  }
  const catalog = {
    data: parts.data,
    failed: !!parts.error,
    reload: () => void parts.reload(),
  };
  return (
    <>
      <div className={styles.toolbar}>
        <div>
          <Link to={PLAYBOOKS_PATH}>{t("playbookEditor.toolbar.all")}</Link>
          <h1>{original ? t("playbooks.detail.edit") : t("playbooks.card.new")}</h1>
          <p>
            {manifest.identity.name && <strong>{manifest.identity.name} · </strong>}
            {dirty ? t("playbookEditor.toolbar.unsaved") : t("playbookEditor.toolbar.local")}
          </p>
          {/* AI authoring lives in HQ (#1611): HQ drafts or changes a playbook on a card the
              operator confirms, through this editor's own save route. */}
          <p className={styles.hint} data-testid="playbook-ask-hq">
            {rich(t("playbookEditor.toolbar.askHq"), [
              (x) => (
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={ask.openAsk}
                >
                  {x}
                </button>
              ),
            ])}
          </p>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={buttons.ghost}
            disabled={busy || !history.past.length}
            onClick={() => step("undo")}
          >
            {t("builder.undo")}
          </button>
          <button
            type="button"
            className={buttons.ghost}
            disabled={busy || !history.future.length}
            onClick={() => step("redo")}
          >
            {t("builder.redo")}
          </button>
          <button
            type="button"
            className={buttons.ghost}
            aria-pressed={details && !chosen.length && !upgrading}
            onClick={() => {
              selectWorkflow("workflow");
              setDetails(true);
            }}
          >
            {t("builder.details")}
          </button>
          {original &&
            revertible &&
            ((baseline.documents[MANIFEST] as Manifest | undefined)?.format ??
              0) >= ROLE_FORMAT && (
              <button
                type="button"
                className={buttons.ghost}
                disabled={busy || dirty}
                title={dirty ? t("playbookEditor.toolbar.saveFirst") : undefined}
                onClick={() => setReverting(true)}
              >
                {t("playbookEditor.toolbar.revert")}
              </button>
            )}
          <button
            type="button"
            className={buttons.primary}
            disabled={busy || (conflict && !compared)}
            onClick={() => void save()}
          >
            {busy
              ? t("playbookEditor.toolbar.working")
              : compared
                ? t("playbookEditor.toolbar.saveCompared")
                : t("playbookEditor.toolbar.save")}
          </button>
        </div>
      </div>
      {notice && <p role="status">{said(t, notice)}</p>}
      {error && (
        <div className={styles.error} role="alert">
          {said(t, error)}
          {errorField && (
            <button
              type="button"
              className={buttons.ghost}
              onClick={showErrorField}
            >
              {t("playbookEditor.conflict.goToField", { field: errorField })}
            </button>
          )}
        </div>
      )}
      {conflict && (
        <section className={styles.conflict} aria-label={t("playbookEditor.conflict.label")}>
          <h2>{t("playbookEditor.conflict.heading")}</h2>
          <p>{t("playbookEditor.conflict.body")}</p>
          <div className={styles.actions}>
            {original && (
              <button
                className={buttons.ghost}
                disabled={busy}
                onClick={() => void current(false)}
              >
                {t("playbookEditor.conflict.compare")}
              </button>
            )}
            <button
              className={buttons.ghost}
              disabled={busy}
              onClick={() => void save(true)}
            >
              {t("playbookEditor.conflict.saveAsNew")}
            </button>
            {original && (
              <button
                className={buttons.ghost}
                disabled={busy}
                onClick={() =>
                  setRemove({
                    title: keep("playbookEditor.conflict.discardTitle"),
                    apply: () => void current(true),
                  })
                }
              >
                {t("playbookEditor.conflict.discard")}
              </button>
            )}
          </div>
          {compared && (
            <>
              <p>{t("playbookEditor.conflict.compareBody")}</p>
              {differences(draft, fromDetail(compared)).map((diff) => (
                <details key={diff.path} open>
                  <summary>{diff.path}</summary>
                  <div className={styles.comparison}>
                    <div>
                      <h3>{t("playbookEditor.conflict.current")}</h3>
                      <pre>{diff.current}</pre>
                    </div>
                    <div>
                      <h3>{t("playbookEditor.conflict.mine")}</h3>
                      <pre>{diff.mine}</pre>
                    </div>
                  </div>
                </details>
              ))}
            </>
          )}
        </section>
      )}
      <PlaybookValidation.Provider
        value={{ field: errorField, message: said(t, error) }}
      >
        <fieldset
          disabled={busy}
          className={styles.body}
          onBlurCapture={() => dispatch({ type: "settle" })}
        >
          <div className={styles.workflowBar}>
            <Choice
              label={t("playbookEditor.workflow.choice")}
              value={path}
              choices={paths.map((p) => ({
                value: p,
                label: (draft.documents[p] as Flow).title,
              }))}
              onChange={viewWorkflow}
            />
            <div className={styles.actions}>
              <button
                type="button"
                className={buttons.ghost}
                disabled={paths.length >= schema.limits.flows}
                onClick={() => {
                  const p = flowPath(freshId("flow"));
                  document(p, {
                    format: manifest.format,
                    title: t("playbookEditor.workflow.newTitle"),
                    steps: [],
                  });
                  show([]);
                  lastNode.current = "";
                }}
              >
                {t("playbookEditor.workflow.add")}
              </button>
              <button
                type="button"
                className={`${buttons.primary} ${styles.addStep}`}
                disabled={!flow || flow.steps.length >= schema.limits.steps}
                onClick={(e) => askBeside(source, e.currentTarget)}
              >
                {t("playbookEditor.workflow.addStep")}
              </button>
              <button
                type="button"
                className={buttons.ghost}
                onClick={() => {
                  setDetails(false);
                  selectWorkflow("workflow");
                }}
              >
                {t("playbookEditor.workflow.properties")}
              </button>
            </div>
          <p role="status" className={styles.hint}>
            {!flow
              ? t("playbookEditor.workflow.statusNone")
              : selectedStep
                ? t("playbookEditor.workflow.statusStep", {
                    workflow: flow.title,
                    n: String(flow.steps.indexOf(selectedStep) + 1),
                    total: String(flow.steps.length),
                    step: selectedStep.title,
                  })
                : t("playbookEditor.workflow.statusWorkflow", { workflow: flow.title })}
          </p>
          </div>
          <div
            ref={workspace}
            className={styles.workspace}
            onKeyDownCapture={(event) => {
              if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !(
                  event.target instanceof Element &&
                  event.target.closest('dialog,[role=dialog]')
                )
              ) {
                event.preventDefault();
                event.stopPropagation();
                selectWorkflow("graph");
              }
            }}
          >
            <aside className={styles.parts} aria-label={t("builder.parts")}>
              <NodePalette parts={catalog} drag onPick={(part) => addPart(part, { after: source })} />
            </aside>
            <section
              aria-label={t("playbookEditor.graph.label")}
              data-panel="graph"
              className={`${styles.graph} ${selectedStep || upgrading ? styles.mobileGraphHidden : ""}`}
            >
              <h2 tabIndex={-1} data-field="steps">
                {t("playbookEditor.graph.heading")}
              </h2>
              {flow ? (
                <div ref={stage} className={styles.stage} tabIndex={-1} onKeyDown={shortcut}>
                  <PlaybookFlowCanvas
                    key={path}
                    steps={steps}
                    selection={chosen}
                    selectionEpoch={selectionEpoch}
                    onSelection={(ids, how) => {
                      show(ids);
                      if (ids.length === 1 && (how === "key" || mobile))
                        setFocusRequest({ target: "step" });
                    }}
                    onBackground={() => selectWorkflow()}
                    onChange={busy ? undefined : (next) => change(next)}
                    positions={layouts[path]}
                    onLayout={move}
                    fitKey={String(loads)}
                    onDropPart={(type, at) => {
                      const part = parts.data?.nodes.find((n) => n.type === type);
                      if (part && !busy) addPart(part, { at });
                    }}
                    onPull={(after, at, x, y) => {
                      opener.current = stage.current;
                      askFor({ after, at }, x, y);
                    }}
                    tools={
                      <>
                        <button
                          type="button"
                          className={buttons.ghost}
                          onClick={() => setView(view === "list" ? "canvas" : "list")}
                        >
                          {view === "list" ? t("builder.view.canvas") : t("builder.view.list")}
                        </button>
                        {clip && (
                          <button type="button" className={buttons.ghost} onClick={() => paste(clip)}>
                            {t("builder.paste")}
                          </button>
                        )}
                      </>
                    }
                    list={
                      view === "list" ? (
                        <PlaybookStepList
                          steps={steps}
                          selection={chosen}
                          onOpen={selectStep}
                          onSelect={(ids) => show(ids, false)}
                          onAddAfter={askBeside}
                          onCopy={(id) => copy([id])}
                          onDuplicate={(id) => paste(copySteps(steps, [id], placed()))}
                          onRemove={(id) => removeAll([id])}
                        />
                      ) : undefined
                    }
                  />
                  {!steps.length && (
                    <div className={styles.empty}>
                      <p>{t("playbooks.canvas.empty")}</p>
                      <button
                        type="button"
                        className={buttons.primary}
                        onClick={(e) => askBeside(undefined, e.currentTarget)}
                      >
                        {t("builder.addTitle")}
                      </button>
                      <button type="button" className={buttons.ghost} onClick={ask.openAsk}>
                        {t("builder.empty.hq")}
                      </button>
                    </div>
                  )}
                  <div className={styles.foot}>
                    {(chosen.length > 1 || (chosen.length === 1 && !open && view === "canvas")) && (
                      <div className={styles.chosen} data-testid="selection-bar">
                        <span role="status">
                          {t("builder.selected", { count: chosen.length, n: String(chosen.length) })}
                        </span>
                        <button type="button" className={buttons.ghost} onClick={() => copy(chosen)}>
                          {t("builder.copy")}
                        </button>
                        <button
                          type="button"
                          className={buttons.ghost}
                          onClick={() => paste(copySteps(steps, chosen, placed()))}
                        >
                          {t("builder.duplicate")}
                        </button>
                        <button type="button" className={buttons.ghost} onClick={() => removeAll(chosen)}>
                          {t("builder.remove")}
                        </button>
                        <button type="button" className={buttons.ghost} onClick={() => show([])}>
                          {t("builder.clear")}
                        </button>
                      </div>
                    )}
                    {note && (
                      <div role="status" className={styles.note}>
                        {said(t, note.text)}
                        {!!note.lost?.length && (
                          <ul>
                            {note.lost.map((l, i) => (
                              <li key={i}>
                                {t("builder.lost.item", {
                                  title: l.title,
                                  what: l.kinds
                                    .map((k) =>
                                      k === "rework"
                                        ? t("builder.lost.rework")
                                        : k === "distinct"
                                          ? t("builder.lost.distinct")
                                          : t("builder.lost.output"),
                                    )
                                    .join(", "),
                                })}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                    {(layout.saveFailed || layout.loadFailed) && (
                      <div role="alert" className={styles.note} data-problem>
                        {layout.saveFailed
                          ? t("builder.layout.saveFailed")
                          : t("builder.layout.loadFailed")}
                        <button type="button" className={buttons.ghost} onClick={layout.retry}>
                          {t("playbookEditor.page.retry")}
                        </button>
                      </div>
                    )}
                  </div>
                  {adding && !mobile && (
                    <AddPartMenu
                      at={adding.point!}
                      title={adding.after ? t("builder.wire", { title: title(adding.after) }) : t("builder.addTitle")}
                      parts={catalog}
                      onPick={(part) => addPart(part, adding)}
                      onClose={() => {
                        setAdding(null);
                        opener.current?.focus();
                      }}
                    />
                  )}
                </div>
              ) : (
                <p>{t("playbookEditor.graph.empty")}</p>
              )}
            </section>
            {flow && selectedStep ? (
              <PlaybookStepEditor
                onBack={() => selectWorkflow("graph")}
                key={`${path}:${selectedStep.id}`}
                step={selectedStep}
                format={flow.format}
                upgradeSteps={upgradeSteps(draft)}
                onUpgrade={(picks) => edit(upgradeToRoles(draft, picks))}
                steps={flow.steps}
                variables={manifest.variables ?? []}
                schema={schema}
                field={`steps[${flow.steps.indexOf(selectedStep)}]`}
                onChange={(s) => edit(withStep(draft, path, s))}
                onMove={(direction) => {
                  const steps = [...flow.steps],
                    index = steps.indexOf(selectedStep);
                  [steps[index], steps[index + direction]] = [
                    steps[index + direction],
                    steps[index],
                  ];
                  document(path, { ...flow, steps });
                }}
                onCopy={() => copy([selectedStep.id])}
                onDuplicate={() => paste(copySteps(steps, [selectedStep.id], placed()))}
                onRemove={() => removeAll([selectedStep.id])}
              />
            ) : upgrading ? (
              <section
                className={styles.inspector}
                aria-label={t("builder.upgrade.title")}
                data-panel="workflow"
              >
                <h2 tabIndex={-1}>{t("builder.upgrade.title")}</h2>
                <p>{t("builder.upgrade.body")}</p>
                <UpgradeRoles
                  upgradeSteps={upgradeSteps(draft)}
                  onUpgrade={(picks) => {
                    edit(upgradeToRoles(draft, picks));
                    selectWorkflow("graph");
                  }}
                  onCancel={() => selectWorkflow("graph")}
                />
              </section>
            ) : chosen.length > 1 ? (
              <section className={styles.inspector} aria-label={t("playbookEditor.step.heading")}>
                <h2>{t("builder.selected", { count: chosen.length, n: String(chosen.length) })}</h2>
                <p>{t("builder.selectedHint")}</p>
              </section>
            ) : details ? (
              <section
                className={styles.inspector}
                aria-label={t("builder.details")}
                data-panel="workflow"
              >
                <h2 tabIndex={-1}>{t("builder.details")}</h2>
          <div className={styles.fields}>
            <TextField
              label={t("playbookEditor.identity.name")}
              value={manifest.identity.name}
              onChange={(v) => identity("name", v)}
              field="identity.name"
            />
            <TextField
              label={t("playbookEditor.identity.summary")}
              value={manifest.identity.summary ?? ""}
              onChange={(v) => identity("summary", v)}
              field="identity.summary"
            />
          </div>
          <details>
            <summary>{t("playbookEditor.identity.advanced")}</summary>
            <div className={styles.fields}>
              <TextField
                label={t("playbookEditor.identity.id")}
                value={manifest.identity.id}
                onChange={(v) => identity("id", v)}
                readOnly={!!original}
                field="identity.id"
              />
              <TextField
                label={t("playbookEditor.identity.publisher")}
                value={manifest.identity.publisher}
                onChange={(v) => identity("publisher", v)}
                field="identity.publisher"
              />
              <TextField
                label={t("playbookEditor.identity.version")}
                value={manifest.identity.version}
                onChange={(v) => identity("version", v)}
                field="identity.version"
              />
              <TextField
                label={t("playbookEditor.identity.domain")}
                value={manifest.identity.domain}
                onChange={(v) => identity("domain", v)}
                field="identity.domain"
              />
            </div>
          </details>
          <details>
            <summary>{t("playbookEditor.readme.summary")}</summary>
            <TextField
              label={t("playbookEditor.readme.field")}
              multiline
              value={draft.readme}
              onChange={(readme) => edit({ ...draft, readme })}
            />
          </details>
          <details>
            <summary>
              {t("playbookEditor.files.summary", { n: String(Object.keys(draft.files).length) })}
            </summary>
            <p>{t("playbookEditor.files.body")}</p>
            <ul>
              {Object.keys(draft.files)
                .sort()
                .map((p) => (
                  <li key={p}>{p}</li>
                ))}
            </ul>
          </details>
              </section>
            ) : (
              <section
                className={styles.inspector}
                aria-label={t("playbookEditor.workflow.properties")}
                data-panel="workflow"
              >
                <h2 tabIndex={-1}>{t("playbookEditor.workflow.properties")}</h2>
                <p>{t("playbookEditor.workflow.hint")}</p>
                {flow && (
                  <>
                    <TextField
                      label={t("playbookEditor.workflow.title")}
                      value={flow.title}
                      field="title"
                      onChange={(title) => document(path, { ...flow, title })}
                    />
                    <TextField
                      label={t("playbookEditor.workflow.description")}
                      multiline
                      value={flow.description ?? ""}
                      field="description"
                      onChange={(description) =>
                        document(path, { ...flow, description })
                      }
                    />
                  </>
                )}
                <h3>{t("playbookEditor.workflow.inputs")}</h3>
                <p className={styles.hint}>{t("playbookEditor.workflow.inputsHint")}</p>
                <PlaybookVariables
                  variables={manifest.variables ?? []}
                  schema={schema}
                  onChange={(variables) =>
                    document(MANIFEST, { ...manifest, variables })
                  }
                />
                <details>
                  <summary>{t("playbookEditor.workflow.advanced")}</summary>
                  {flow && (
                    <TextField
                      label={t("playbookEditor.workflow.id")}
                      value={flowId(path)}
                      readOnly
                    />
                  )}
                  <Choice
                    label={t("playbookEditor.workflow.default")}
                    value={manifest.flows?.default ?? ""}
                    choices={paths.map((p) => ({
                      value: flowId(p),
                      label: (draft.documents[p] as Flow).title,
                    }))}
                    optional
                    field="flows.default"
                    onChange={(value) =>
                      document(MANIFEST, {
                        ...manifest,
                        flows: value ? { default: value } : {},
                      })
                    }
                  />
                </details>
                {flow && (
                  <button
                    type="button"
                    className={buttons.ghost}
                    onClick={() =>
                      setRemove({
                        title: keep("playbookEditor.remove.workflow", { title: flow.title }),
                        apply: () => {
                          const documents = { ...draft.documents };
                          delete documents[path];
                          if (manifest.flows?.default === flowId(path))
                            documents[MANIFEST] = { ...manifest, flows: {} };
                          edit({ ...draft, documents });
                          dispatch({ type: "view", path: paths.find((p) => p !== path) ?? "" });
                          lastNode.current = "";
                          selectWorkflow("workflow");
                        },
                      })
                    }
                  >
                    {t("playbookEditor.workflow.remove")}
                  </button>
                )}
              </section>
            )}
          </div>
        </fieldset>
      </PlaybookValidation.Provider>
      {adding && mobile && (
        <AddPartSheet
          title={t("builder.addTitle")}
          hint={adding.after && t("builder.addAfter", { title: title(adding.after) })}
          parts={catalog}
          openerRef={opener}
          onPick={(part) => addPart(part, adding)}
          onClose={() => setAdding(null)}
        />
      )}
      {reverting && (
        <PlaybookDialog
          tag={t("playbookEditor.dialog.tag")}
          title={t("playbookEditor.revert.title")}
          confirmLabel={t("playbookEditor.revert.confirm")}
          onCancel={() => setReverting(false)}
          onConfirm={() => {
            setReverting(false);
            void revertFormat();
          }}
        >
          <p>{t("playbookEditor.revert.body")}</p>
        </PlaybookDialog>
      )}
      {remove && (
        <PlaybookDialog
          tag={t("playbookEditor.dialog.tag")}
          title={said(t, remove.title)}
          confirmLabel={t("playbookEditor.remove.confirm")}
          danger
          onCancel={() => setRemove(null)}
          onConfirm={() => {
            remove.apply();
            setRemove(null);
          }}
        >
          <p>{t("playbookEditor.remove.body")}</p>
        </PlaybookDialog>
      )}
      {blocker.state === "blocked" && (
        <PlaybookDialog
          tag={t("playbookEditor.leave.tag")}
          title={t("playbookEditor.leave.title")}
          confirmLabel={t("playbookEditor.leave.confirm")}
          busy={busy}
          danger
          onCancel={() => blocker.reset()}
          onConfirm={() => blocker.proceed()}
        >
          <p>{t("playbookEditor.leave.body")}</p>
        </PlaybookDialog>
      )}
    </>
  );
}
