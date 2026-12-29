/** One bundle draft, explicit workflow/step Properties, and revision-fenced recovery (#1392). */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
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
  newStep,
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
} from "../components/playbooks/playbookDraft";
import type { PlaybookDetail, PlaybookWriteResult } from "../types/playbooks";
import buttons from "../components/ui/actionButton.module.css";
import styles from "../components/playbooks/playbookEditor.module.css";
import { PlaybookFlowCanvas } from "../components/playbooks/PlaybookFlowCanvas";

/** A notice a save hands to the page it navigates to: a kept message (#2614), or text from an
 *  older tab's history entry. */
function savedNoticeOf(state: unknown): Said {
  const v = (state as { savedNotice?: unknown } | null)?.savedNotice;
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string")
    return v as Said;
  return "";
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
  const [draft, setDraft] = useState<Draft>(() => structuredClone(baseline));
  const [revision, setRevision] = useState(original?.revision ?? null);
  const [path, setPath] = useState(
    () =>
      Object.keys(baseline.documents).find((p) => p.startsWith("flows/")) ?? "",
  );
  const [selected, setSelected] = useState("");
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
  const dirty = !same(draft, baseline);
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
  const paths = Object.keys(draft.documents).filter(
    (p) => p.startsWith("flows/") && p.endsWith(".toml"),
  );
  const flow = draft.documents[path] as Flow | undefined;
  const selectedStep = flow?.steps.find((s) => s.id === selected);
  function edit(next: Draft) {
    setDraft(next);
    setNotice("");
    setError("");
    setErrorField("");
  }
  function selectWorkflow(restoreNode = true) {
    setSelected("");
    setSelectionEpoch((epoch) => epoch + 1);
    setFocusRequest({ target: restoreNode ? "graph" : "workflow" });
  }
  function selectStep(id: string) {
    setSelectionEpoch((epoch) => epoch + 1);
    lastNode.current = id;
    setSelected(id);
    setFocusRequest({ target: "step" });
  }

  function addStep() {
    if (!flow) return;
    const step = newStep();
    document(path, { ...flow, steps: [...flow.steps, step] });
    selectStep(step.id);
  }
  function document(path: string, doc: Draft["documents"][string]) {
    edit({ ...draft, documents: { ...draft.documents, [path]: doc } });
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
  function adopt(pb: PlaybookDetail) {
    const next = fromDetail(pb);
    setDraft(next);
    setBaseline(next);
    setRevision(pb.revision);
    setRevertible(!!pb.revertible);
    setConflict(false);
    setCompared(null);
    setError("");
    setErrorField("");
    setSelected("");
    lastNode.current = "";
    setPath((old) =>
      next.documents[old]
        ? old
        : (Object.keys(next.documents).find((p) => p.startsWith("flows/")) ??
          ""),
    );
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
      adopt(pb);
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
      adopt(pb);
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
        adopt(pb);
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
    if (errorPath) setPath(errorPath);
    setSelected("");
    if (match) {
      const f = draft.documents[errorPath ?? path] as Flow;
      const step = f?.steps[Number(match[1])];
      if (step) {
        lastNode.current = step.id;
        setSelected(step.id);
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
  return (
    <>
      <div className={styles.toolbar}>
        <div>
          <Link to={PLAYBOOKS_PATH}>{t("playbookEditor.toolbar.all")}</Link>
          <h1>{original ? t("playbooks.detail.edit") : t("playbooks.card.new")}</h1>
          <p>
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
        <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0 }}>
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
          <div className={styles.workflowBar}>
            <Choice
              label={t("playbookEditor.workflow.choice")}
              value={path}
              choices={paths.map((p) => ({
                value: p,
                label: (draft.documents[p] as Flow).title,
              }))}
              onChange={(p) => {
                setPath(p);
                setSelected("");
                lastNode.current = "";
              }}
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
                  setPath(p);
                  setSelected("");
                  lastNode.current = "";
                }}
              >
                {t("playbookEditor.workflow.add")}
              </button>
              <button
                type="button"
                className={buttons.ghost}
                disabled={!flow || flow.steps.length >= schema.limits.steps}
                onClick={addStep}
              >
                {t("playbookEditor.workflow.addStep")}
              </button>
              <button
                type="button"
                className={buttons.ghost}
                onClick={() => selectWorkflow(false)}
              >
                {t("playbookEditor.workflow.properties")}
              </button>
            </div>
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
          <div
            ref={workspace}
            className={styles.workspace}
            onKeyDownCapture={(event) => {
              if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !(
                  event.target instanceof Element &&
                  event.target.closest("dialog")
                )
              ) {
                event.preventDefault();
                event.stopPropagation();
                selectWorkflow();
              }
            }}
          >
            <section
              aria-label={t("playbookEditor.graph.label")}
              data-panel="graph"
              className={`${styles.graph} ${selectedStep ? styles.mobileGraphHidden : ""}`}
            >
              <h2 tabIndex={-1} data-field="steps">
                {t("playbookEditor.graph.heading")}
              </h2>
              <p className={styles.hint}>{t("playbookEditor.graph.hint")}</p>
              {flow ? (
                <PlaybookFlowCanvas
                  key={path}
                  steps={flow.steps}
                  selected={selectedStep?.id}
                  selectionEpoch={selectionEpoch}
                  onSelect={selectStep}
                  onBackground={() => selectWorkflow(false)}
                  onChange={
                    busy
                      ? undefined
                      : (steps) => document(path, { ...flow, steps })
                  }
                />
              ) : (
                <p>{t("playbookEditor.graph.empty")}</p>
              )}
            </section>
            {flow && selectedStep ? (
              <PlaybookStepEditor
                onBack={() => selectWorkflow()}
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
                onRemove={() =>
                  setRemove({
                    title: keep("playbookEditor.remove.step", { title: selectedStep.title }),
                    apply: () => {
                      document(path, {
                        ...flow,
                        steps: flow.steps.filter(
                          (s) => s.id !== selectedStep.id,
                        ),
                      });
                      lastNode.current = "";
                      selectWorkflow();
                    },
                  })
                }
              />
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
                          const files = { ...draft.files };
                          delete files[path];
                          if (manifest.flows?.default === flowId(path))
                            documents[MANIFEST] = { ...manifest, flows: {} };
                          edit({ ...draft, documents, files });
                          setPath(paths.find((p) => p !== path) ?? "");
                          lastNode.current = "";
                          selectWorkflow(false);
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
        </fieldset>
      </PlaybookValidation.Provider>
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
