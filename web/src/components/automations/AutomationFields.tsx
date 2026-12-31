/** An automation's own fields outside the wizard (#3033): the canvas's panel. The same components
 *  the wizard shows, one below the other, over the same form, so both can only offer the same. */
import { useId, useMemo, useState } from "react";

import { engineLabel, useEngineRoster } from "../../app/engineRoster";
import { galleryProblem } from "../../lib/actions";
import {
  deliveryChecks,
  eventsSkipped,
  messengers,
  reviewerOptions,
  stepProblems,
  type EditorForm,
} from "../../lib/automations";
import { said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { Automation, AutomationList } from "../../types/automations";
import type { StartProject } from "../../types/flowChanges";
import { RunPlaybookFields } from "../actions/RunPlaybookFields";
import { useActions } from "../actions/useActions";
import { FolderPickerModal } from "../FolderPickerModal";
import { useWebhookDetail, useWebhooks } from "../webhooks/useWebhooks";
import styles from "./automations.module.css";
import fields from "./automationFields.module.css";
import type { useAutomationList } from "./useAutomationList";
import { useNowS, useProjects } from "./useAutomations";
import { useWizardReads } from "./useWizardReads";
import { StepEvents } from "./wizard/StepEvents";
import { StepLimits } from "./wizard/StepLimits";
import { StepWhat } from "./wizard/StepWhat";
import { StepWhen } from "./wizard/StepWhen";
import { timeZones } from "./wizard/time";

export interface PlayOn {
  flow: string;
  title: string;
  projects: StartProject[];
}
interface Props {
  form: EditorForm;
  onForm: (next: EditorForm) => void;
  /** Something that came with a change, not a change of its own. */
  onAmend?: (next: EditorForm) => void;
  saved: Automation | null;
  part: "when" | "what";
  /** It runs this workflow of a playbook, and nothing else can be chosen. */
  play?: PlayOn;
  onNewWebhook: () => void;
}

export function AutomationFields({ list, ...props }: Props & { list: ReturnType<typeof useAutomationList> }) {
  const t = useT();
  if (list.list) return <Fields {...props} list={list.list} />;
  return list.error ? (
    <div role="alert" className={`${styles.notice} ${styles.noticeBad}`}>
      {said(t, list.error)}
      <button type="button" className={styles.ghost} onClick={list.reload}>
        {t("automations.list.retry")}
      </button>
    </div>
  ) : (
    <p role="status">{t("automations.editor.loading")}</p>
  );
}

function Fields({ form, onForm, onAmend, saved, part, play, onNewWebhook, list }: Props & { list: AutomationList }) {
  const t = useT();
  const uid = useId();
  useEngineRoster();
  const nowS = useNowS();
  const zones = useMemo(() => timeZones(), []);
  const webhooks = useWebhooks();
  const hook = useWebhookDetail(form.triggerKind === "webhook" ? form.webhookId : "");
  const shape = hook.detail?.last_shape ?? null;
  const checks = deliveryChecks(form, shape);
  const problems = stepProblems(form);
  const steps = {
    form,
    set: <K extends keyof EditorForm>(k: K, v: EditorForm[K]) => onForm({ ...form, [k]: v }),
    update: (fn: (f: EditorForm) => EditorForm) => onForm(fn(form)),
    f: (name: string) => `${uid}-${name}`,
  };
  return (
    <div className={fields.root} data-testid="automation-fields">
      {part === "when" && (
        <>
          <StepWhen {...steps} inPanel list={list} zones={zones} webhooks={webhooks} nowS={nowS} saved={saved} onNewWebhook={onNewWebhook} />
          {/* A webhook's events can only be chosen once there is a webhook. */}
          {!eventsSkipped(form) && form.webhookId && (
            <section>
              <h3>{t("automations.editor.headingEvents")}</h3>
              <StepEvents
                {...steps}
                detail={hook.detail}
                detailError={hook.error}
                onReload={hook.reload}
                problems={[...problems.events, ...checks.events.problems]}
                warnings={checks.events.warnings}
              />
            </section>
          )}
          {play && (
            <section>
              <h3>{t("canvas.start.runs")}</h3>
              <RunPlaybookFields
                form={form}
                update={steps.update}
                f={steps.f}
                listHook={form.triggerKind === "webhook"}
                shape={shape ?? []}
                projects={play.projects.map((p) => ({
                  id: p.id,
                  name: p.ready ? p.name : t("canvas.start.projectOld", { name: p.name }),
                  disabled: !p.ready,
                }))}
                fixed={{
                  flow: play.flow,
                  title: play.title,
                  onTeam: (playTeam) => onAmend?.({ ...form, playTeam }),
                }}
              />
            </section>
          )}
        </>
      )}
      {part === "what" && <What {...steps} saved={saved} list={list} shape={shape} problems={[...problems.what, ...checks.what.problems]} warnings={checks.what.warnings} />}
      {(part === "what" || play) && (
        <section>
          <h3>{t("automations.editor.headingLimits")}</h3>
          <StepLimits {...steps} list={list} />
          {problems.limits.map((p) => (
            <p key={p} role="status" className={styles.hint}>
              {p}
            </p>
          ))}
        </section>
      )}
    </div>
  );
}

type What = React.ComponentProps<typeof StepWhat>;
function What({
  saved,
  list,
  shape,
  problems,
  warnings,
  ...steps
}: Pick<What, "form" | "set" | "update" | "f" | "problems" | "warnings"> & {
  saved: Automation | null;
  list: AutomationList;
  shape: What["shape"] | null;
}) {
  const t = useT();
  const reads = useWizardReads();
  const actions = useActions();
  const projects = useProjects();
  const [picking, setPicking] = useState<HTMLElement | null>(null);
  const engines = list.engines ?? [];
  const gallery = galleryProblem(actions);
  return (
    <>
      <StepWhat
        {...steps}
        inPanel
        list={list}
        actions={actions}
        stored={{
          engine: saved?.action?.kind === "start_session" ? saved.action.engine : "",
          sessionKey: saved?.action?.kind === "send_to_session" ? saved.action.session_key : "",
        }}
        projects={(projects ?? []).filter((p) => !p.archived || p.id === steps.form.projectId)}
        messengers={reads.connectors ? messengers(reads.connectors) : null}
        sessions={reads.sessions}
        templates={reads.templates}
        variables={reads.variables}
        // Both change the saved automation at once, so they stay with the wizard.
        switchButton={null}
        onNewSecret={null}
        newSecretBusy={false}
        secretPanel={null}
        onPickFolder={setPicking}
        shape={shape ?? []}
        problems={gallery ? [...problems, gallery] : problems}
        warnings={warnings}
        savedDestination={saved?.destination ?? null}
        specialists={
          reads.specialists === null ? null : reviewerOptions(reads.specialists, engines, engineLabel)
        }
        specialistsFailed={reads.specialistsFailed}
      />
      {picking && (
        <FolderPickerModal
          initialPath={steps.form.folder || undefined}
          title={t("automations.editor.folderTitle")}
          onPick={(p) => {
            steps.set("folder", p);
            setPicking(null);
          }}
          onCancel={() => setPicking(null)}
          returnFocusTo={picking}
        />
      )}
    </>
  );
}
