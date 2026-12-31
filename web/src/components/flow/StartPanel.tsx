/** One start of a playbook, beside the canvas (#3033): the automation's own fields. Turning it on
 *  is the automation's own approval, never part of the canvas's Save. */
import { useCallback, useEffect, useRef, useState } from "react";

import { api, ApiError } from "../../lib/api";
import { formFromAutomation, type EditorForm } from "../../lib/automations";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { automationEditPath, automationPath, projectPath } from "../../lib/routes";
import type { Automation } from "../../types/automations";
import type { FlowStarts } from "../../types/flowChanges";
import { AutomationFields, type PlayOn } from "../automations/AutomationFields";
import type { useAutomationList } from "../automations/useAutomationList";
import { errorSaid } from "../automations/errorSaid";
import { useEnableFlow } from "../automations/useEnableFlow";
import { TextField } from "../playbooks/PlaybookStepEditor";
import buttons from "../ui/actionButton.module.css";
import side from "../playbooks/playbookEditor.module.css";
import type { StartEdit, StartView } from "./startEdits";

export interface StartPanelProps {
  start: StartView;
  edit: StartEdit | undefined;
  read: FlowStarts | null;
  list: ReturnType<typeof useAutomationList>;
  play: Omit<PlayOn, "projects">;
  /** `null`: as it is saved, nothing to change. */
  /** A change of it was sent and not answered: setting it back is a change of its own. */
  sent: boolean;
  onChange: (edit: StartEdit | null) => void;
  onAmend: (edit: StartEdit) => void;
  onRemove: () => void;
  onBack: () => void;
  /** With what is entered so far, so the page can bring it back. */
  onNewWebhook: (edit: StartEdit) => void;
  /** Leaves for a page that settles something this start needs; the draft is kept meanwhile. */
  onLeaveTo: (path: string) => void;
  /** Where the playbook is added to a project. */
  addTo: string;
  /** The saved starts have to be read again. */
  onSaved: () => void;
}

export function StartPanel(props: StartPanelProps) {
  const { start, edit, read, list, play, onChange, onAmend, onRemove, onBack, onSaved } = props;
  const t = useT();
  const tz = list.list?.limits.timezone || "UTC";
  const [saved, setSaved] = useState<Automation | null>(null);
  const [error, setError] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  const id = start.saved?.id;
  const revision = start.saved?.revision;
  const asked = useRef(0);
  const load = useCallback(async () => {
    if (!id) return;
    const n = ++asked.current;
    setError("");
    try {
      const a = await api.automation(id);
      if (n === asked.current) setSaved(a);
    } catch (e) {
      if (n !== asked.current) return;
      setError(e instanceof ApiError && e.status === 404 ? keep("canvas.start.gone") : errorSaid(e));
    }
  }, [id]);
  useEffect(() => {
    // Read again when the canvas learned of another revision. The state lands after the await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, revision]);
  const enable = useEnableFlow(
    useCallback(
      (a: Automation | null) => {
        if (a) setSaved(a);
        onSaved();
      },
      [onSaved],
    ),
  );
  async function turnOff() {
    if (!saved) return;
    setBusy(true);
    try {
      setSaved(await api.automationVerb(saved.id, "disable"));
      onSaved();
    } catch (e) {
      setError(errorSaid(e));
    } finally {
      setBusy(false);
    }
  }

  const base = saved ? formFromAutomation(saved, tz) : null;
  const form = edit && edit.op !== "remove" ? edit.form : base;
  const flow = play.flow;
  function editOf(next: EditorForm): StartEdit | null {
    if (edit?.op === "create") return { ...edit, form: next };
    if (!saved || edit?.op === "remove") return null;
    return { op: "change", revision: edit?.revision ?? saved.revision, flow, form: next };
  }
  function put(next: EditorForm, amend = false) {
    const to = editOf(next);
    if (!to) return;
    if (amend) onAmend(to);
    else onChange(!props.sent && to.op === "change" && JSON.stringify(next) === JSON.stringify(base) ? null : to);
  }
  const projects = read?.projects ?? [];
  const project = projects.find((p) => p.id === (start.saved?.project_id ?? ""));
  // An automation can only be checked against a project that has these steps.
  const old = !!start.saved && project?.ready === false;
  const stale = !!saved && edit?.op === "change" && edit.revision !== saved.revision;
  const nowhere = !!read && !projects.length;
  return (
    <section className={side.inspector} aria-label={t("canvas.start.panel")} data-panel="start" data-testid="start-panel">
      <h2 tabIndex={-1}>{start.name || t("canvas.start.unnamed")}</h2>
      <button type="button" className={buttons.ghost} onClick={onBack}>
        {t("canvas.start.back")}
      </button>
      {error && (
        <div role="alert" className={side.error}>
          {said(t, error)}
          <button type="button" className={buttons.ghost} onClick={() => void load()}>
            {t("playbookEditor.page.retry")}
          </button>
        </div>
      )}
      {nowhere && (
        <div role="status" className={side.conflict}>
          <p>{t("canvas.start.noProject")}</p>
          <button type="button" className={buttons.primary} onClick={() => props.onLeaveTo(props.addTo)}>
            {t("canvas.start.addProject")}
          </button>
        </div>
      )}
      {old && (
        <div role="status" className={side.conflict} data-testid="start-old">
          <p>
            {start.saved!.enabled
              ? t("canvas.start.oldOn", { project: project!.name })
              : t("canvas.start.oldOff", { project: project!.name })}
          </p>
          <button
            type="button"
            className={buttons.ghost}
            onClick={() => props.onLeaveTo(projectPath(project!.id, "playbook"))}
          >
            {t("canvas.update.open", { name: project!.name })}
          </button>
        </div>
      )}
      {stale && (
        <div role="alert" className={side.conflict} data-testid="start-stale">
          <p>{t("canvas.start.stale")}</p>
          <div className={side.actions}>
            <button type="button" className={buttons.ghost} onClick={() => onChange(null)}>
              {t("canvas.start.takeTheirs")}
            </button>
            <button
              type="button"
              className={buttons.ghost}
              onClick={() => onChange({ ...edit, revision: saved.revision })}
            >
              {t("canvas.start.keepMine")}
            </button>
          </div>
        </div>
      )}
      {!form && !error && <p role="status">{t("automations.editor.loading")}</p>}
      {form && (
        <>
          <fieldset className={side.plain} disabled={old}>
            <TextField label={t("canvas.start.name")} value={form.name} onChange={(name) => put({ ...form, name })} />
            <AutomationFields
              list={list}
              form={form}
              onForm={(next) => put(next)}
              onAmend={(next) => {
                if (edit) put(next, true);
              }}
              saved={saved}
              part="when"
              play={{ ...play, projects }}
              onNewWebhook={() => {
                const now = editOf(form);
                if (now) props.onNewWebhook(now);
              }}
            />
          </fieldset>
          <div className={side.actions}>
            {saved && (!saved.enabled || saved.needs_reapproval) && (
              <button
                type="button"
                className={buttons.primary}
                disabled={!!edit || old}
                title={edit ? t("automations.editor.saveFirst") : undefined}
                onClick={() => enable.open(saved)}
              >
                {saved.needs_reapproval ? t("automations.row.approve") : t("automations.row.enable")}
              </button>
            )}
            {saved?.enabled && (
              <button type="button" className={buttons.ghost} disabled={busy || !!edit} onClick={() => void turnOff()}>
                {t("automations.row.turnOff")}
              </button>
            )}
            <button
              type="button"
              className={buttons.ghost}
              onClick={onRemove}
            >
              {t("canvas.start.remove")}
            </button>
          </div>
          {saved && (
            <p className={side.hint}>
              <button type="button" className={side.linkButton} onClick={() => props.onLeaveTo(automationPath(saved.id))}>
                {t("canvas.start.runsLink")}
              </button>{" "}
              <button type="button" className={side.linkButton} onClick={() => props.onLeaveTo(automationEditPath(saved.id))}>
                {t("canvas.start.wizard")}
              </button>
            </p>
          )}
        </>
      )}
      {enable.dialog}
    </section>
  );
}
