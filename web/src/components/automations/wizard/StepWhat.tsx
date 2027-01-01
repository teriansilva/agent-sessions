/** Step 3 — What (#2221 P2b): start a session, message a session, or tell HQ — and,
 *  on a schedule or Run now, start a mission, as before. A webhook starts or messages an API session
 *  only. "Tell HQ" puts the message in the operator's notifications; HQ is told only that a message
 *  from this automation arrived (never what it says) and never acts on it.
 *
 *  A template message's fields each take a FIXED value or, on a webhook from the list, a value FROM
 *  THE DELIVERY: one field of it (never a list), read as a type (number, choice from a list, short
 *  text, yes/no). A value that fails its type refuses that delivery and nothing starts. Only the
 *  template's own typed fields can be filled this way — never a library field, never a secret.
 *
 *  The action is picked from the action gallery (#2248 P1, `GET /api/actions`): a compact,
 *  searchable list of what this trigger can start, the same list Library → Actions shows. */
import { useState } from "react";
import { Link } from "react-router-dom";

import { useBrand } from "../../../app/brand";
import { engineLabel, rosterReady, runsInTerminal } from "../../../app/engineRoster";
import { said } from "../../../lib/i18n/said";
import { useT } from "../../../lib/i18n/useT";
import { settingsPath } from "../../../routes/settingsTabs";
import { MissionBypass } from "../MissionBypass";
import { LegacyTerminalStamp, SwitchToApiButton } from "../SwitchToApi";
import {
  AUTONOMY_WORDS,
  MAPPED_TYPE_WORDS,
  CHOICES_MAX,
  agentPicker,
  fromListHook,
  type messengers as messengersOf,
  mappableFields,
  sessionEngine,
  sessionPicker,
  specialistChoices,
  withAction,
  withEngine,
  type ReviewerOption,
  withFieldSource,
  type EditorForm,
  type MappingDraft,
} from "../../../lib/automations";
import type { Session, Template, TemplateVariable } from "../../../types/api";
import type { AutomationList, Autonomy, MappedType } from "../../../types/automations";
import type { ShapeField } from "../../../types/webhooks";
import styles from "../automations.module.css";
import { ActionPicker } from "../../actions/ActionBits";
import type { useActions } from "../../actions/useActions";
import { offeredActions } from "../../../lib/actions";
import { AllActionsLink } from "../../actions/AllActionsLink";
import { CallWebhookFields } from "../../actions/CallWebhookFields";
import { PublishArtifactFields } from "../../actions/PublishArtifactFields";
import { RunLocalFields } from "../../actions/RunLocalFields";
import { RunPlaybookFields } from "../../actions/RunPlaybookFields";
import type { ReactNode } from "react";
import { CloseSessionFields } from "./CloseSessionFields";
import { Fold, Seg, StepIssues, type StepProps } from "./bits";
import w from "./wizard.module.css";

type Kind = EditorForm["actionKind"];

/** The actions this wizard knows how to set up. The gallery (`GET /api/actions`) says which exist,
 *  what each is called and which trigger starts it; an action this build has no fields for is not
 *  offered (#2248 P1). */
const KNOWN: readonly Kind[] = Object.keys({
  start_mission: 1,
  start_session: 1,
  send_to_session: 1,
  tell_hq: 1,
  send_message: 1,
  call_webhook: 1,
  publish_artifact: 1,
  write_memory: 1,
  run_command: 1,
  run_script: 1,
  close_session: 1,
  run_playbook: 1,
} satisfies Record<Kind, 1>) as Kind[];

export function StepWhat({
  form,
  set,
  update,
  f,
  list,
  actions,
  stored,
  projects,
  messengers,
  sessions,
  templates,
  variables,
  switchButton,
  onPickFolder,
  shape,
  problems,
  warnings,
  savedDestination,
  onNewSecret,
  newSecretBusy,
  secretPanel,
  specialists,
  specialistsFailed,
  inPanel = false,
}: StepProps & {
  /** Beside the canvas (#3033): its list of parts is where the action is chosen. */
  inPanel?: boolean;
  /** The specialist read failed (not "there are none"). */
  specialistsFailed: boolean;
  /** "Run as a specialist" (#2222): the specialists an automation may start, or `null` while they
   *  load. */
  specialists: ReviewerOption[] | null;
  /** "Call a webhook" (#2248 P2): the SAVED destination's state, and making a new secret. */
  savedDestination: { url: string; secret_set: boolean } | null;
  onNewSecret: (() => void) | null;
  newSecretBusy: boolean;
  secretPanel: ReactNode;
  list: AutomationList;
  /** The action gallery, owned by the editor so its readiness holds the step (#2248 P1). */
  actions: ReturnType<typeof useActions>;
  /** What the SAVED automation targets ("" for none, or a new one): a terminal target stays
   *  visible in its picker, stamped, though a new automation is offered API agents only. */
  stored: { engine: string; sessionKey: string };
  projects: { id: string; name: string; default_folder?: string | null }[];
  /** The messengers "Send a message" may use, or `null` while they load (#2248 P2). */
  messengers: ReturnType<typeof messengersOf> | null;
  sessions: Session[] | null;
  templates: Template[] | null;
  variables: TemplateVariable[];
  /** "Switch to API client" for the SAVED automation, when it has one to switch to. */
  switchButton: Parameters<typeof SwitchToApiButton>[0] | null;
  onPickFolder: (opener: HTMLElement) => void;
  shape: ShapeField[];
  problems: string[];
  warnings: string[];
}) {
  // The model (fixed for now), permission bypass and closing are folded away; either on keeps
  // them open.
  const t = useT();
  const brand = useBrand();
  const [moreOpen, setMoreOpen] = useState<boolean | null>(null);
  const engines = list.engines ?? [];
  const hook = form.triggerKind === "webhook";
  const listHook = fromListHook(form);
  // What it does comes from the action gallery (#2248 P1): the actions whose manifest says this
  // trigger starts them, in the gallery's order. The server's check at save is the authority.
  const offered = actions.gallery
    ? offeredActions(actions.gallery.actions, form.triggerKind, KNOWN)
    : [];
  const template = templates?.find((x) => x.id === form.templateId) ?? null;
  const mappable = listHook ? mappableFields(template) : [];
  // API first (#2244): the pickers offer API agents and API sessions; what the automation already
  // targets stays visible, whatever it runs in.
  const agents = agentPicker(engines, [stored.engine, form.engine], engineLabel);
  const keepSessions = [stored.sessionKey, form.sessionKey].filter(Boolean);
  const sessionChoices = sessionPicker(sessions ?? [], keepSessions);
  const sessionKnown = sessionChoices.some((s) => s.id === form.sessionKey);
  const terminal = (engine: string) => listHook && runsInTerminal(engine) === true;
  const messenger = messengers?.find((m) => m.instance.id === form.connector) ?? null;
  const msgWord =
    form.actionKind === "start_mission"
      ? t("automationWizard.action.msgInstruction")
      : form.actionKind === "start_session"
        ? t("automationWizard.action.msgFirst")
        : form.actionKind === "write_memory"
          ? t("automationWizard.action.msgNote")
          : t("automationWizard.action.msgMessage");
  const setMapping = (field: string, patch: Partial<MappingDraft>) =>
    update((x) => ({
      ...x,
      fromDelivery: { ...x.fromDelivery, [field]: { ...x.fromDelivery[field], ...patch } },
    }));

  return (
    <>
      {actions.error && (
        <div className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="action-kind-error">
          <strong>{t("automationWizard.action.actionsFailed")}</strong>
          <span>
            {t("automationWizard.action.actionsFailedBody", {
              error: said(t, actions.error),
              last: actions.gallery ? "yes" : "no",
            })}
          </span>
          <div className={styles.noticeRow}>
            <button type="button" className={styles.ghost} onClick={actions.reload} disabled={actions.loading}>
              {actions.loading ? t("automationWizard.action.retrying") : t("automationWizard.action.retry")}
            </button>
          </div>
        </div>
      )}
      {actions.gallery && actions.loading && !actions.error && (
        <p className={styles.hint} role="status" data-testid="action-kind-checking">
          {t("automationWizard.action.actionsChecking")}
        </p>
      )}
      {inPanel ? null : actions.gallery ? (
        <ActionPicker
          gallery={actions.gallery}
          offered={offered}
          value={form.actionKind}
          onChange={(v) => update((x) => withAction(x, v as Kind))}
          testId="action-kind"
        />
      ) : (
        !actions.error && (
          <p className={styles.hint} role="status">
            {t("automationWizard.action.actionsLoading")}
          </p>
        )
      )}
      {!inPanel && <p className={styles.hint} data-testid="action-why">
        {hook
          ? t("automationWizard.action.whyWebhook")
          : t("automationWizard.action.whySchedule")}{" "}
        {/* The Actions page has no menu entry (#2626): this is its way in. A new tab, so the
            draft in this editor stays where it is. */}
        <AllActionsLink className={styles.link} />
      </p>}

      {form.actionKind === "start_mission" && (
        <div className={styles.fields}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("project")}>
              {t("automationWizard.action.project")}
            </label>
            <select
              id={f("project")}
              className={styles.control}
              value={form.projectId}
              onChange={(e) => set("projectId", e.target.value)}
              data-testid="mission-project"
            >
              <option value="">{t("automationWizard.action.chooseProject")}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.default_folder ? ` · ${p.default_folder}` : ""}
                </option>
              ))}
              {form.projectId && !projects.some((p) => p.id === form.projectId) && (
                <option value={form.projectId}>{form.projectId}</option>
              )}
            </select>
          </div>
          <div className={`${styles.field} ${styles.full}`}>
            <label className={styles.label} htmlFor={f("autonomy")}>
              {t("automationWizard.action.autonomy")}
            </label>
            <select
              id={f("autonomy")}
              className={styles.control}
              value={form.autonomy}
              onChange={(e) => set("autonomy", e.target.value as Autonomy)}
              data-testid="mission-autonomy"
            >
              {(Object.keys(AUTONOMY_WORDS) as Autonomy[]).map((k) => (
                <option key={k} value={k}>
                  {AUTONOMY_WORDS[k]}
                </option>
              ))}
            </select>
            <p className={styles.hint}>
              {t("automationWizard.action.autonomyHint")}
            </p>
          </div>
          <MissionBypass checked={form.bypass} onChange={(v) => set("bypass", v)} />
        </div>
      )}

      {form.actionKind === "start_session" && (
        <div className={styles.fields}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("engine")}>
              {t("automationWizard.action.agent")}
            </label>
            <select
              id={f("engine")}
              className={styles.control}
              value={form.engine}
              onChange={(e) => update((x) => withEngine(x, e.target.value, specialists ?? []))}
              aria-describedby={f("engine-note")}
              data-testid="session-engine"
            >
              <option value="">{t("automationWizard.action.chooseAgent")}</option>
              {agents.offered.map((id) => (
                <option key={id} value={id}>
                  {engineLabel(id)}
                </option>
              ))}
              {agents.kept.map((id) => (
                <option key={id} value={id} disabled={terminal(id)}>
                  {terminal(id) ? t("automationWizard.action.agentTerminal", { agent: engineLabel(id) }) : engineLabel(id)}
                </option>
              ))}
            </select>
            {form.engine && runsInTerminal(form.engine) === true && <LegacyTerminalStamp />}
            {switchButton && <SwitchToApiButton {...switchButton} />}
            {agents.offered.length ? (
              <p id={f("engine-note")} className={styles.hint} data-testid="engine-api-note">
                {t("automationWizard.action.apiAgents")}
              </p>
            ) : (
              // Not while the roster is still loading: that is "not known yet", never "none".
              rosterReady() && <p id={f("engine-note")} className={styles.hint} data-testid="engine-none">
                {t("automationWizard.action.noApiAgent")}{" "}
                <Link className={styles.link} to={settingsPath("agents")}>
                  {t("automationWizard.action.settingsAgents")}
                </Link>
              </p>
            )}
            {agents.why.length > 0 && (
              <details className={w.why} data-testid="engine-why">
                <summary className={w.whyHead}>{t("automationWizard.action.whyNotListed")}</summary>
                <ul className={w.whyList}>
                  {agents.why.map((x) => (
                    <li key={x.id}>{x.line}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
          <SpecialistField
            form={form}
            update={update}
            f={f}
            options={specialists}
            failed={specialistsFailed}
          />
          <div className={`${styles.field} ${styles.full}`}>
            <label className={styles.label} htmlFor={f("folder")}>
              {t("automationWizard.action.folder")}
            </label>
            <div className={styles.inline}>
              <input
                id={f("folder")}
                className={`${styles.control} ${styles.mono}`}
                value={form.folder}
                readOnly
                placeholder={t("automationWizard.action.chooseFolder")}
                data-testid="session-folder"
              />
              <button type="button" className={styles.ghost} onClick={(e) => onPickFolder(e.currentTarget)}>
                {t("automationWizard.action.choose")}
              </button>
            </div>
          </div>
          <div className={styles.full}>
            <Fold
              summary={t("automationWizard.action.more")}
              open={moreOpen ?? (form.bypass || form.closeWhenDone)}
              onToggle={setMoreOpen}
              testId="session-more"
            >
              <div className={styles.fields}>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor={f("model")}>
                      {t("automationWizard.action.model")}
                    </label>
                    <select id={f("model")} className={styles.control} disabled value="default" aria-describedby={f("model-hint")}>
                      <option value="default">{t("automationWizard.action.modelDefault")}</option>
                    </select>
                    <p id={f("model-hint")} className={styles.hint}>
                      {t("automationWizard.action.modelHint")}
                    </p>
                  </div>
                  <div className={`${styles.field} ${styles.full}`}>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={form.bypass}
                        onChange={(e) => set("bypass", e.target.checked)}
                        data-testid="session-bypass"
                      />
                      {t("automationWizard.action.bypass")}
                    </label>
                    {form.bypass && (
                      <p className={`${styles.notice} ${styles.noticeWarn}`}>
                        <strong>{t("automationWizard.action.bypassWarn")}</strong>
                        <span>{t("automationWizard.action.bypassWarnBody")}</span>
                      </p>
                    )}
                  </div>
                  <div className={`${styles.field} ${styles.full}`}>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={form.closeWhenDone}
                        onChange={(e) => set("closeWhenDone", e.target.checked)}
                        aria-describedby={f("close-hint")}
                        data-testid="session-close-when-done"
                      />
                      {t("automationWizard.action.closeWhenDone")}
                    </label>
                    <p id={f("close-hint")} className={styles.hint}>
                      {t("automationWizard.action.closeHint")}
                    </p>
                  </div>
              </div>
            </Fold>
          </div>
        </div>
      )}

      {form.actionKind === "close_session" && (
        <CloseSessionFields form={form} update={update} f={f} automations={list.automations} shape={shape} />
      )}

      {form.actionKind === "tell_hq" && (
        <p className={styles.hint} data-testid="tell-hq-what">
          {t("automationWizard.action.tellHq")}
        </p>
      )}

      {form.actionKind === "send_message" && (
        <div className={styles.fields} data-testid="send-message-fields">
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("connector")}>
              {t("automationWizard.action.sendWith")}
            </label>
            <select
              id={f("connector")}
              className={styles.control}
              value={form.connector}
              onChange={(e) => update((x) => ({ ...x, connector: e.target.value, recipient: "" }))}
              data-testid="send-connector"
            >
              <option value="">
                {messengers == null ? t("automationWizard.action.loading") : t("automationWizard.action.chooseMessenger")}
              </option>
              {(messengers ?? []).map((m) => (
                <option key={m.instance.id} value={m.instance.id} disabled={!m.instance.send}>
                  {m.instance.send
                    ? messengerName(m)
                    : t("automationWizard.action.cantSend", { name: messengerName(m) })}
                </option>
              ))}
              {form.connector && !messenger && <option value={form.connector}>{form.connector}</option>}
            </select>
            {messengers != null && !messengers.some((m) => m.instance.send) && (
              <p className={styles.hint} data-testid="send-connector-none">
                {t("automationWizard.action.noMessenger")}{" "}
                <Link className={styles.link} to={settingsPath("ai-hq", "hq-connectors")}>
                  {t("automationWizard.action.setUpMessenger")}
                </Link>
              </p>
            )}
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("recipient")}>
              {messenger?.instance.sender !== undefined ? t("automationWizard.action.to") : t("automationWizard.action.chat")}
            </label>
            <select
              id={f("recipient")}
              className={styles.control}
              value={form.recipient}
              disabled={!form.connector}
              onChange={(e) => set("recipient", e.target.value)}
              data-testid="send-recipient"
            >
              <option value="">{t("automationWizard.action.chooseRecipient")}</option>
              {(messenger?.instance.recipients ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                  {r.label !== r.id ? ` · ${r.id}` : ""}
                </option>
              ))}
              {form.recipient && !messenger?.instance.recipients?.some((r) => r.id === form.recipient) && (
                <option value={form.recipient}>{form.recipient}</option>
              )}
            </select>
          </div>
          <p className={`${styles.hint} ${styles.full}`} data-testid="send-message-what">
            {messenger?.instance.sender
              ? t("automationWizard.action.sendWhatFrom", { sender: messenger.instance.sender })
              : t("automationWizard.action.sendWhat")}
          </p>
        </div>
      )}

      {form.actionKind === "write_memory" && (
        <div className={styles.fields} data-testid="write-memory-fields">
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("note-project")}>
              {t("automationWizard.action.project")}
            </label>
            <select
              id={f("note-project")}
              className={styles.control}
              value={form.projectId}
              onChange={(e) => set("projectId", e.target.value)}
              data-testid="note-project"
            >
              <option value="">{t("automationWizard.action.chooseProject")}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              {form.projectId && !projects.some((p) => p.id === form.projectId) && (
                <option value={form.projectId}>{form.projectId}</option>
              )}
            </select>
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("note-title")}>
              {t("automationWizard.action.title")}
            </label>
            <input
              id={f("note-title")}
              className={styles.control}
              value={form.noteTitle}
              maxLength={120}
              onChange={(e) => set("noteTitle", e.target.value)}
              data-testid="note-title"
            />
          </div>
          <p className={`${styles.hint} ${styles.full}`} data-testid="write-memory-what">
            {t("automationWizard.action.memoryWhat", { product: brand.name })}
          </p>
        </div>
      )}

      {form.actionKind === "publish_artifact" && (
        <PublishArtifactFields
          form={form}
          update={update}
          f={f}
          listHook={listHook}
          shape={shape}
          projects={projects}
        />
      )}

      {(form.actionKind === "run_command" || form.actionKind === "run_script") && (
        <RunLocalFields
          form={form}
          update={update}
          f={f}
          listHook={listHook}
          shape={shape}
          projects={projects}
        />
      )}

      {form.actionKind === "run_playbook" && (
        <RunPlaybookFields
          form={form}
          update={update}
          f={f}
          listHook={listHook}
          shape={shape}
          projects={projects}
        />
      )}

      {form.actionKind === "call_webhook" && (
        <>
          <CallWebhookFields
            form={form}
            update={update}
            f={f}
            listHook={listHook}
            shape={shape}
            saved={savedDestination}
            onNewSecret={onNewSecret}
            newSecretBusy={newSecretBusy}
          />
          {secretPanel}
        </>
      )}

      {form.actionKind === "send_to_session" && (
        <div className={styles.field}>
          <label className={styles.label} htmlFor={f("session")}>
            {t("automationWizard.action.session")}
          </label>
          <select
            id={f("session")}
            className={styles.control}
            value={form.sessionKey}
            onChange={(e) => set("sessionKey", e.target.value)}
            data-testid="send-session"
          >
            <option value="">{t("automationWizard.action.chooseSession")}</option>
            {sessionChoices.map((s) => (
              <option key={s.id} value={s.id} disabled={terminal(s.engine)}>
                {t("automationWizard.action.sessionOption", {
                  title: s.title || t("automationWizard.action.untitled"),
                  agent: engineLabel(s.engine),
                  running: s.running ? "yes" : "no",
                  terminal: terminal(s.engine) ? "yes" : "no",
                })}
              </option>
            ))}
            {form.sessionKey && !sessionKnown && <option value={form.sessionKey}>{form.sessionKey}</option>}
          </select>
          {form.sessionKey && runsInTerminal(sessionEngine(form.sessionKey)) === true && <LegacyTerminalStamp />}
          {form.sessionKey && (
            <p className={`${styles.hint} ${styles.mono}`} data-testid="send-session-key">
              {form.sessionKey}
            </p>
          )}
          <p className={styles.hint} data-testid="send-session-api-note">
            {t("automationWizard.action.apiSessions")}
          </p>
          <p className={styles.hint}>
            {t("automationWizard.action.sendSessionHint", {
              webhook: listHook && sessionEngine(form.sessionKey) === "" ? "yes" : "no",
            })}
          </p>
        </div>
      )}

      {form.actionKind !== "call_webhook" &&
        form.actionKind !== "publish_artifact" &&
        form.actionKind !== "close_session" &&
        form.actionKind !== "run_command" &&
        form.actionKind !== "run_playbook" &&
        form.actionKind !== "run_script" && (
        <>
          <div className={styles.fields}>
            <div className={styles.field}>
              <label className={styles.label} htmlFor={f("mode")}>
                {msgWord}
              </label>
              <select
                id={f("mode")}
                className={styles.control}
                value={form.messageMode}
                onChange={(e) => set("messageMode", e.target.value as EditorForm["messageMode"])}
                data-testid="message-mode"
              >
                <option value="text">{t("automationWizard.action.plainText")}</option>
                <option value="template">{t("automationWizard.action.template")}</option>
              </select>
            </div>
            {form.messageMode === "template" && (
              <div className={styles.field}>
                <label className={styles.label} htmlFor={f("template")}>
                  {t("automationWizard.action.template")}
                </label>
                <select
                  id={f("template")}
                  className={styles.control}
                  value={form.templateId}
                  onChange={(e) =>
                    update((x) => ({ ...x, templateId: e.target.value, values: {}, fromDelivery: {} }))
                  }
                  data-testid="message-template"
                >
                  <option value="">{t("automationWizard.action.chooseTemplate")}</option>
                  {(templates ?? []).map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {form.messageMode === "text" && (
              <div className={`${styles.field} ${styles.full}`}>
                <label className={styles.label} htmlFor={f("text")}>
                  {form.actionKind === "start_mission" ? t("automationWizard.action.missionText") : t("automationWizard.action.sendText")}
                </label>
                <textarea
                  id={f("text")}
                  className={styles.control}
                  value={form.text}
                  onChange={(e) => set("text", e.target.value)}
                  data-testid="message-text"
                />
                {listHook && (
                  <p className={styles.hint}>
                    {t("automationWizard.action.plainHint")}
                  </p>
                )}
              </div>
            )}
          </div>
          {form.messageMode === "template" && template && (
            <>
              <p className={styles.hint}>
                {t("automationWizard.action.pinned", { webhook: listHook ? "yes" : "no" })}
              </p>
              <datalist id={f("map-shape")}>
                {shape
                  .filter((s) => !s.path.includes("[]") && s.type !== "list" && s.type !== "object")
                  .map((s) => (
                    <option key={s.path} value={s.path}>
                      {s.type}
                    </option>
                  ))}
              </datalist>
              <div data-testid="template-values">
                {template.fields.map((fld) => {
                  const lib = variables.find((v) => v.name === fld.name);
                  const map = form.fromDelivery[fld.name];
                  const canMap = mappable.includes(fld.name);
                  const label = fld.label || fld.name;
                  return (
                    <div key={fld.name} className={w.valueRow} data-testid="template-field" data-field={fld.name}>
                      <div className={w.valueHead}>
                        <label className={styles.label} htmlFor={f(map ? `map-${fld.name}` : `v-${fld.name}`)}>
                          {label}
                        </label>
                        {canMap ? (
                          <Seg<"fixed" | "delivery">
                            label={t("automationWizard.action.source", { label })}
                            value={map ? "delivery" : "fixed"}
                            onChange={(v) => update((x) => withFieldSource(x, fld.name, v))}
                            testId="field-source"
                            options={[
                              { value: "fixed", label: t("automationWizard.action.fixed") },
                              { value: "delivery", label: t("automationWizard.action.fromDelivery") },
                            ]}
                          />
                        ) : (
                          <span className={styles.fieldSource}>
                            {fld.source === "library"
                              ? t("automationWizard.action.fromLibrary")
                              : fld.kind === "secret"
                                ? t("automationWizard.action.typedSecret")
                                : t("automationWizard.action.fixedValue")}
                          </span>
                        )}
                      </div>
                      {fld.source === "library" ? (
                        <input
                          id={f(`v-${fld.name}`)}
                          className={`${styles.control} ${styles.mono}`}
                          readOnly
                          value={
                            lib?.kind === "secret"
                              ? t("automationWizard.action.libSecret", { token: `{{${fld.name}}}`, name: fld.name })
                              : lib
                                ? `{{${fld.name}}} → ${lib.value ?? ""}`
                                : t("automationWizard.action.libMissing", { token: `{{${fld.name}}}` })
                          }
                        />
                      ) : map ? (
                        <div className={w.mapFields}>
                          <input
                            id={f(`map-${fld.name}`)}
                            className={`${styles.control} ${styles.mono}`}
                            list={f("map-shape")}
                            value={map.path}
                            maxLength={160}
                            placeholder={t("automationWizard.action.mapPlaceholder")}
                            aria-label={t("automationWizard.action.mapPath", { label })}
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            onChange={(e) => setMapping(fld.name, { path: e.target.value.trim() })}
                            data-testid="map-path"
                          />
                          <select
                            className={styles.control}
                            value={map.type}
                            aria-label={t("automationWizard.cond.readAs", { label })}
                            onChange={(e) => setMapping(fld.name, { type: e.target.value as MappedType })}
                            data-testid="map-type"
                          >
                            {(Object.keys(MAPPED_TYPE_WORDS) as MappedType[]).map((mt) => (
                              <option key={mt} value={mt}>
                                {MAPPED_TYPE_WORDS[mt]}
                              </option>
                            ))}
                          </select>
                          {map.type === "choice" && (
                            <div
                              className={`${w.values} ${styles.full}`}
                              role="group"
                              aria-label={t("automationWizard.action.choices", { label })}
                              data-testid="map-choices"
                            >
                              {(map.choices.length ? map.choices : [""]).map((c, j) => (
                                <div key={j} className={w.choiceLine}>
                                  <input
                                    className={styles.control}
                                    value={c}
                                    placeholder={t("automationWizard.action.choicePlaceholder", { n: String(j + 1) })}
                                    aria-label={t("automationWizard.action.choiceLabel", { label, n: String(j + 1) })}
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    onChange={(e) => {
                                      const next = map.choices.length ? [...map.choices] : [""];
                                      next[j] = e.target.value;
                                      setMapping(fld.name, { choices: next });
                                    }}
                                    data-testid="map-choice"
                                  />
                                  <button
                                    type="button"
                                    className={w.remove}
                                    aria-label={t("automationWizard.action.choiceRemove", { n: String(j + 1) })}
                                    disabled={map.choices.length <= 1}
                                    onClick={() =>
                                      setMapping(fld.name, { choices: map.choices.filter((_, k) => k !== j) })
                                    }
                                    data-testid="map-choice-remove"
                                  >
                                    ×
                                  </button>
                                </div>
                              ))}
                              <div className={w.actions}>
                                <button
                                  type="button"
                                  className={styles.ghost}
                                  disabled={map.choices.length >= CHOICES_MAX}
                                  onClick={() =>
                                    setMapping(fld.name, {
                                      choices: [...(map.choices.length ? map.choices : [""]), ""],
                                    })
                                  }
                                  data-testid="map-choice-add"
                                >
                                  {t("automationWizard.cond.addValue")}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      ) : (
                        <input
                          id={f(`v-${fld.name}`)}
                          className={styles.control}
                          value={form.values[fld.name] ?? ""}
                          placeholder={fld.default || undefined}
                          disabled={fld.kind === "secret"}
                          onChange={(e) => set("values", { ...form.values, [fld.name]: e.target.value })}
                          data-testid="field-value"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
          {form.actionKind === "write_memory" ? (
            <p className={styles.hint}>
              {t("automationWizard.action.secretNote")}
            </p>
          ) : form.actionKind === "send_message" ? (
            <p className={styles.hint}>
              {t("automationWizard.action.secretMessage", { product: brand.name })}
            </p>
          ) : form.actionKind === "tell_hq" ? (
            <p className={styles.hint}>
              {t("automationWizard.action.secretHq")}
            </p>
          ) : form.actionKind !== "send_to_session" && (
            <p className={styles.hint}>
              {form.actionKind === "start_mission"
                ? t("automationWizard.action.secretMission")
                : t("automationWizard.action.secretSession")}
            </p>
          )}
        </>
      )}

      <StepIssues problems={problems} warnings={warnings} />
    </>
  );
}

/** A messenger as its option names it: its label, and the login it was tested with. */
function messengerName(m: NonNullable<ReturnType<typeof messengersOf>>[number]): string {
  return `${m.label}${m.instance.tested?.login ? ` · ${m.instance.tested.login}` : ""}`;
}

/** "Run as a specialist" (#2222): the session runs as one specialist, pinned to its current version
 *  (its skills, model and effort). Only specialists on the session's agent are offered; a stored pin
 *  to an older version says so, and choosing it again pins the current one. */
function SpecialistField({
  form,
  update,
  f,
  options,
  failed,
}: Pick<StepProps, "form" | "update" | "f"> & { options: ReviewerOption[] | null; failed: boolean }) {
  const t = useT();
  const choices = specialistChoices(options ?? [], form.engine);
  const current = choices.find((o) => o.id === form.specialistId) ?? null;
  const stale = !!form.specialistId && (!current || current.version !== form.specialistVersion);
  const noteId = f("specialist-note");
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={f("specialist")}>
        {t("automationWizard.specialist.label")}
      </label>
      <select
        id={f("specialist")}
        className={styles.control}
        value={form.specialistId}
        disabled={options === null || (!choices.length && !form.specialistId)}
        onChange={(e) => {
          const o = choices.find((c) => c.id === e.target.value) ?? null;
          update((x) => ({
            ...x,
            specialistId: o ? o.id : "",
            specialistVersion: o ? o.version : null,
          }));
        }}
        aria-describedby={noteId}
        data-testid="session-specialist"
      >
        <option value="">
          {options === null
            ? t("automationWizard.specialist.loading")
            : choices.length || form.specialistId
              ? t("automationWizard.specialist.none")
              : t("automationWizard.specialist.noneAvailable")}
        </option>
        {stale && (
          <option value={form.specialistId}>
            {t("automationWizard.specialist.pinnedOption", {
              id: form.specialistId,
              version: String(form.specialistVersion ?? "?"),
            })}
          </option>
        )}
        {choices.map((o) => (
          <option key={o.id} value={o.id} disabled={!!o.blocked && o.id !== form.specialistId}>
            {o.label}
            {o.blocked ? ` — ${o.blocked}` : ""}
          </option>
        ))}
      </select>
      <p id={noteId} className={styles.hint} data-testid="specialist-note">
        {failed
          ? t("automationWizard.specialist.failed")
          : stale && current
          ? t("automationWizard.specialist.newer", {
              pinned: String(form.specialistVersion),
              current: String(current.version),
            })
          : stale
            ? t("automationWizard.specialist.gone")
            : form.engine && options !== null && !choices.length
              ? t("automationWizard.specialist.noneOnAgent")
              : t("automationWizard.specialist.note")}
      </p>
    </div>
  );
}
