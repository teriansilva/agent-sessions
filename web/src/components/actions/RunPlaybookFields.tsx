/** "Run a playbook" in the wizard's What step (#2221 P3): a project, one procedure of the playbook
 *  deployed in it, and the team that runs it. Each run starts ONE mission from that procedure.
 *
 *  The procedures, the inputs a pull request may pick and the team come from the server's read
 *  (`GET /api/actions/procedures`): the team is what the specialist pool gives the procedure now,
 *  shown with the same lines the consent will show. The save checks all of it again and pins the
 *  plan. On a webhook from the list a run can be about one item: the delivery names it by a
 *  repository address (one of those written here) and a number, and never chooses anything else. */
import { useEffect, useEffectEvent, useState } from "react";

import { useBrand } from "../../app/brand";
import { api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  CONDITIONS_MAX,
  errorWords,
  PLAY_PATHS,
  PLAY_PER_ITEM_MAX,
  PLAY_UNATTENDED_DAYS,
  type ConditionDraft,
  type EditorForm,
  type PlayClose,
  type PlayItem,
  type PlayStart,
} from "../../lib/automations";
import type { ActionProcedures } from "../../types/actions";
import type { ShapeField } from "../../types/webhooks";
import styles from "../automations/automations.module.css";
import { MissionBypass } from "../automations/MissionBypass";
import { ConditionRow } from "../automations/wizard/StepEvents";
import { Fold, Seg } from "../automations/wizard/bits";
import w from "../automations/wizard/wizard.module.css";

type Update = (fn: (f: EditorForm) => EditorForm) => void;

/** Stands for "errorWords knew nothing better": never a real answer. */
const NO_WORDS = "\u0000";

export function RunPlaybookFields({
  form,
  update,
  f,
  listHook,
  shape,
  projects,
  fixed,
}: {
  form: EditorForm;
  update: Update;
  f: (name: string) => string;
  listHook: boolean;
  shape: ShapeField[];
  projects: { id: string; name: string; default_folder?: string | null; disabled?: boolean }[];
  /** On a playbook's canvas (#3033): it runs that workflow, in a project of that playbook. */
  fixed?: {
    flow: string;
    title: string;
    /** The server's team for it, when the form holds none. No change of the operator's. */
    onTeam: (team: EditorForm["playTeam"]) => void;
  };
}) {
  const t = useT();
  const brand = useBrand();
  const [read, setRead] = useState<{ project: string; got: ActionProcedures | null; error: Said }>({
    project: "",
    got: null,
    error: "",
  });
  const [planOpen, setPlanOpen] = useState(false);
  const [wakeOpen, setWakeOpen] = useState<boolean | null>(null);
  const setWake = (playWake: ConditionDraft[]) => update((x) => ({ ...x, playWake }));
  const projectId = form.projectId;
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    api.actionProcedures(projectId).then(
      (got) => live && setRead({ project: projectId, got, error: "" }),
      (e: unknown) => {
        if (!live) return;
        const words = errorWords(e, NO_WORDS);
        setRead({
          project: projectId,
          got: null,
          error: words === NO_WORDS ? keep("actions.play.readFailed") : words,
        });
      },
    );
    return () => {
      live = false;
    };
  }, [projectId]);
  const current: { got: ActionProcedures | null; error: Said } =
    read.project === projectId ? read : { got: null, error: "" };
  const listed = current.got?.procedures ?? [];
  const chosen = listed.find((p) => p.flow_id === form.playFlow) ?? null;
  const project = projects.find((p) => p.id === projectId);
  const team = fixed && !Object.keys(form.playTeam).length ? chosen?.team : null;
  const onTeam = useEffectEvent((found: EditorForm["playTeam"]) => fixed?.onTeam({ ...found }));
  useEffect(() => {
    if (team && Object.keys(team).length) onTeam(team);
  }, [team]);
  const released = current.got?.unattended === true;
  const variables = Object.keys(chosen?.variables ?? {});

  // The team is the server's proposal for the chosen procedure: taken when the procedure is
  // picked, and again when a saved automation's own team is empty. A saved team stays as it is.
  const pick = (flowId: string) => {
    const p = listed.find((x) => x.flow_id === flowId);
    update((x) => ({ ...x, playFlow: flowId, playTeam: { ...(p?.team ?? {}) }, playVariable: "" }));
  };
  const teamRows = Object.entries(form.playTeam).sort(([a], [b]) => a.localeCompare(b));
  const proposed = chosen?.team ?? null;
  const differs =
    proposed !== null && chosen !== null && JSON.stringify(sorted(proposed)) !== JSON.stringify(sorted(form.playTeam));

  return (
    <div className={styles.fields} data-testid="run-playbook-fields">
      <div className={styles.field}>
        <label className={styles.label} htmlFor={f("play-project")}>
          {t("actions.publish.project")}
        </label>
        <select
          id={f("play-project")}
          className={styles.control}
          value={projectId}
          onChange={(e) =>
            update((x) => ({ ...x, projectId: e.target.value, playFlow: fixed?.flow ?? "", playTeam: {}, playVariable: "" }))
          }
          data-testid="play-project"
        >
          <option value="">{t("actions.chooseProject")}</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id} disabled={p.disabled}>
              {p.name}
              {p.default_folder ? ` · ${p.default_folder}` : ""}
            </option>
          ))}
          {projectId && !project && <option value={projectId}>{projectId}</option>}
        </select>
      </div>

      {fixed ? (
        <div className={styles.field} data-testid="play-fixed">
          {current.error ? (
            <p className={styles.hint} role="alert">
              {said(t, current.error)}
            </p>
          ) : projectId && !current.got ? (
            <p className={styles.hint} role="status">
              {t("actions.play.reading")}
            </p>
          ) : current.got && !chosen ? (
            <p className={`${styles.notice} ${styles.noticeWarn}`} role="status">
              {t("canvas.start.notInProject", { workflow: fixed.title, project: project?.name ?? projectId })}
            </p>
          ) : chosen && (!chosen.ready || chosen.team === null) ? (
            <p className={`${styles.notice} ${styles.noticeWarn}`} role="status">
              {chosen.ready ? chosen.team_reason : chosen.reason}
            </p>
          ) : null}
        </div>
      ) : (
      <div className={styles.field}>
        <label className={styles.label} htmlFor={f("play-flow")}>
          {t("actions.play.procedure")}
        </label>
        <select
          id={f("play-flow")}
          className={styles.control}
          value={form.playFlow}
          disabled={!projectId}
          onChange={(e) => pick(e.target.value)}
          aria-describedby={f("play-flow-hint")}
          data-testid="play-flow"
        >
          <option value="">
            {!projectId
              ? t("actions.script.projectFirst")
              : current.got
                ? listed.length
                  ? t("actions.play.choose")
                  : t("actions.play.none")
                : current.error
                  ? t("actions.play.failedOption")
                  : t("actions.play.reading")}
          </option>
          {listed.map((p) => (
            <option key={p.flow_id} value={p.flow_id} disabled={!p.ready || p.team === null}>
              {!p.ready
                ? t("actions.play.notReady", { title: p.title })
                : p.team === null
                  ? t("actions.play.noTeam", { title: p.title })
                  : p.title}
            </option>
          ))}
          {form.playFlow && !chosen && <option value={form.playFlow}>{form.playFlow}</option>}
        </select>
        {current.error ? (
          <p id={f("play-flow-hint")} className={styles.hint} role="alert" data-testid="play-flow-error">
            {said(t, current.error)}
          </p>
        ) : current.got?.reason ? (
          <p id={f("play-flow-hint")} className={styles.hint} role="status" data-testid="play-no-playbook">
            {t("actions.play.noPlaybook", { reason: capital(current.got.reason) })}
          </p>
        ) : (
          <p id={f("play-flow-hint")} className={styles.hint}>
            {current.got?.playbook
              ? t("actions.play.fromPlaybook", { name: current.got.playbook.name })
              : t("actions.play.eachRun")}
          </p>
        )}
        {listed
          .filter((p) => !p.ready || p.team === null)
          .map((p) => (
            <p key={p.flow_id} className={styles.hint} data-testid="play-flow-unusable">
              {p.title}: {p.ready ? p.team_reason : p.reason}
            </p>
          ))}
      </div>
      )}

      {form.playFlow && (!fixed || chosen) && (
        <div className={`${styles.field} ${styles.full}`} data-testid="play-team">
          <span className={styles.label}>{t("actions.play.team")}</span>
          {teamRows.length ? (
            <ul className={styles.scopeLines} aria-label={t("actions.play.team")}>
              {teamRows.map(([step, who]) => (
                <li key={step} data-testid="play-team-row">
                  {step}: {who.id} v{who.version}
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.hint}>{t("actions.play.noAgentSteps")}</p>
          )}
          <p className={styles.hint}>{t("actions.play.teamHint")}</p>
          {differs && (
            <div className={styles.notice} role="status" data-testid="play-team-differs">
              <strong>{t("actions.play.differsTitle")}</strong>
              <span>{t("actions.play.differsBody")}</span>
              <div className={styles.noticeRow}>
                <button
                  type="button"
                  className={styles.ghost}
                  onClick={() => update((x) => ({ ...x, playTeam: { ...proposed } }))}
                  data-testid="play-team-take"
                >
                  {t("actions.play.takeTeam")}
                </button>
              </div>
            </div>
          )}
          {chosen && chosen.lines.length > 0 && !differs && (
            <Fold summary={t("actions.play.planCovers")} open={planOpen} onToggle={setPlanOpen} testId="play-plan">
              <ul className={styles.scopeLines}>
                {chosen.lines.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </Fold>
          )}
        </div>
      )}

      <div className={`${styles.field} ${styles.full}`}>
        <span className={styles.label}>{t("actions.play.approves")}</span>
        {/* Offered only where it can be chosen: an install that switched unattended runs off
            shows the one answer it has, and a saved unattended automation can still be set back. */}
        {(released || form.playStart === "unattended") && (
          <Seg<PlayStart>
            label={t("actions.play.approves")}
            value={form.playStart}
            onChange={(v) => update((x) => ({ ...x, playStart: v }))}
            testId="play-start"
            options={[
              { value: "approval", label: t("actions.play.approveEach") },
              { value: "unattended", label: t("actions.play.unattended") },
            ]}
          />
        )}
        {form.playStart === "approval" ? (
          <p className={styles.hint} data-testid="play-start-what">
            {t("actions.play.approvalWhat")}
          </p>
        ) : (
          <p className={`${styles.notice} ${styles.noticeWarn}`} role="status" data-testid="play-start-what">
            <strong>{t("actions.play.unattendedTitle")}</strong>
            <span>{t("actions.play.unattendedBody", { days: String(PLAY_UNATTENDED_DAYS) })}</span>
          </p>
        )}
        {current.got && !released && (
          <p className={styles.hint} data-testid="play-unattended-held">
            {t("actions.play.unattendedHeld", { product: brand.name })}
          </p>
        )}
      </div>

      <div className={`${styles.field} ${styles.full}`}>
        <span className={styles.label}>{t("actions.play.closes")}</span>
        <Seg<PlayClose>
          label={t("actions.play.closes")}
          value={form.playClose}
          onChange={(v) => update((x) => ({ ...x, playClose: v }))}
          testId="play-close"
          options={[
            { value: "operator", label: t("actions.play.closeOperator") },
            { value: "routine", label: t("actions.play.closeRoutine") },
          ]}
        />
        {form.playClose === "operator" ? (
          <p className={styles.hint} data-testid="play-close-what">
            {t("actions.play.closeOperatorWhat")}
          </p>
        ) : (
          <p className={`${styles.notice} ${styles.noticeWarn}`} role="status" data-testid="play-close-what">
            <strong>{t("actions.play.closeRoutineTitle")}</strong>
            <span>{t("actions.play.closeRoutineBody")}</span>
          </p>
        )}
      </div>

      <MissionBypass
        checked={form.bypass}
        onChange={(v) => update((x) => ({ ...x, bypass: v }))}
      />

      {listHook && (
        <div className={`${styles.field} ${styles.full}`}>
          <span className={styles.label}>{t("actions.play.about")}</span>
          <Seg<"none" | Exclude<PlayItem, "">>
            label={t("actions.play.about")}
            value={form.playItem || "none"}
            onChange={(v) =>
              update((x) =>
                v === "none"
                  ? { ...x, playItem: "", playVariable: "" }
                  : {
                      ...x,
                      playItem: v,
                      playNumberPath: PLAY_PATHS[v].number,
                      playRevisionPath: PLAY_PATHS[v].revision,
                      playVariable: v === "pull_request" ? x.playVariable : "",
                    },
              )
            }
            testId="play-item"
            options={[
              { value: "none", label: t("actions.play.aboutNone") },
              { value: "pull_request", label: t("actions.play.aboutPr") },
              { value: "issue", label: t("actions.play.aboutIssue") },
            ]}
          />
          <p className={styles.hint}>
            {form.playItem
              ? t("actions.play.aboutItemHint")
              : t("actions.play.aboutNoneHint")}
          </p>
        </div>
      )}

      {listHook && form.playItem && (
        <>
          <datalist id={f("play-shape")}>
            {shape
              .filter((s) => !s.path.includes("[]"))
              .map((s) => (
                <option key={s.path} value={s.path} />
              ))}
          </datalist>
          <div className={`${styles.field} ${styles.full}`}>
            <label className={styles.label} htmlFor={f("play-repos")}>
              {t("actions.play.repos")}
            </label>
            <textarea
              id={f("play-repos")}
              className={`${styles.control} ${styles.mono}`}
              rows={2}
              value={form.playRepos}
              placeholder={t("actions.example.repoUrl")}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => update((x) => ({ ...x, playRepos: e.target.value }))}
              aria-describedby={f("play-repos-hint")}
              data-testid="play-repos"
            />
            <p id={f("play-repos-hint")} className={styles.hint}>
              {t("actions.play.reposHint")}
            </p>
          </div>
          <PathField
            id={f("play-repo-path")}
            list={f("play-shape")}
            label={t("actions.play.repoPath")}
            value={form.playRepoPath}
            placeholder={t("actions.example.repoPath")}
            onChange={(v) => update((x) => ({ ...x, playRepoPath: v }))}
            testId="play-repo-path"
          />
          <PathField
            id={f("play-number-path")}
            list={f("play-shape")}
            label={t("actions.play.numberPath")}
            value={form.playNumberPath}
            placeholder={PLAY_PATHS[form.playItem].number}
            onChange={(v) => update((x) => ({ ...x, playNumberPath: v }))}
            testId="play-number-path"
          />
          <PathField
            id={f("play-revision-path")}
            list={f("play-shape")}
            label={t("actions.play.revisionPath")}
            value={form.playRevisionPath}
            placeholder={t("actions.example.revisionPath")}
            hint={t("actions.play.revisionHint")}
            onChange={(v) => update((x) => ({ ...x, playRevisionPath: v }))}
            testId="play-revision-path"
          />
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("play-per-item")}>
              {t("actions.play.perItem")}
            </label>
            <input
              id={f("play-per-item")}
              className={styles.control}
              type="number"
              inputMode="numeric"
              min={1}
              max={PLAY_PER_ITEM_MAX}
              value={Number.isFinite(form.playPerItem) ? form.playPerItem : ""}
              onChange={(e) => update((x) => ({ ...x, playPerItem: Number(e.target.value) }))}
              aria-describedby={f("play-per-item-hint")}
              data-testid="play-per-item"
            />
            <p id={f("play-per-item-hint")} className={styles.hint}>
              {t("actions.play.perItemHint")}
            </p>
          </div>
          {form.playItem === "pull_request" && (variables.length > 0 || form.playVariable) && (
            <div className={styles.field}>
              <label className={styles.label} htmlFor={f("play-variable")}>
                {t("actions.play.variable")}
              </label>
              <select
                id={f("play-variable")}
                className={styles.control}
                value={form.playVariable}
                onChange={(e) => update((x) => ({ ...x, playVariable: e.target.value }))}
                aria-describedby={f("play-variable-hint")}
                data-testid="play-variable"
              >
                <option value="">{t("actions.play.variableNone")}</option>
                {variables.map((v) => (
                  <option key={v} value={v}>
                    {t("actions.play.variableOption", { name: v })}
                  </option>
                ))}
                {form.playVariable && !variables.includes(form.playVariable) && (
                  <option value={form.playVariable}>{form.playVariable}</option>
                )}
              </select>
              <p id={f("play-variable-hint")} className={styles.hint}>
                {t("actions.play.variableHint", { product: brand.name })}
              </p>
            </div>
          )}
          <div className={`${styles.field} ${styles.full}`} data-testid="play-wake">
            <Fold
              summary={
                form.playWake.length
                  ? t("actions.play.wakeCount", { n: String(form.playWake.length) })
                  : t("actions.play.wake")
              }
              open={wakeOpen ?? form.playWake.length > 0}
              onToggle={setWakeOpen}
              testId="play-wake-fold"
            >
              <p className={styles.hint}>
                {t("actions.play.wakeHint")}
              </p>
              <datalist id={f("wake-shape")}>
                {shape.map((x) => (
                  <option key={x.path} value={x.path}>
                    {x.type}
                  </option>
                ))}
              </datalist>
              {form.playWake.map((c, i) => (
                <ConditionRow
                  key={i}
                  i={i}
                  c={c}
                  f={(name) => f(`wake-${name}`)}
                  shape={shape}
                  onChange={(patch) => setWake(form.playWake.map((x, j) => (j === i ? { ...x, ...patch } : x)))}
                  onRemove={() => setWake(form.playWake.filter((_, j) => j !== i))}
                />
              ))}
              <div className={w.actions}>
                <button
                  type="button"
                  className={styles.ghost}
                  disabled={form.playWake.length >= CONDITIONS_MAX}
                  onClick={() =>
                    setWake([
                      ...form.playWake,
                      { path: "", op: "exists", values: [{ text: "", type: "text", unset: true }] },
                    ])
                  }
                  data-testid="play-wake-add"
                >
                  {t("actions.play.addCondition")}
                </button>
              </div>
            </Fold>
          </div>
        </>
      )}

      <p className={`${styles.hint} ${styles.full}`} data-testid="run-playbook-what">
        {t("actions.play.what")}
      </p>
    </div>
  );
}

function PathField({
  id,
  list,
  label,
  value,
  placeholder,
  hint,
  onChange,
  testId,
}: {
  id: string;
  list: string;
  label: string;
  value: string;
  placeholder: string;
  hint?: string;
  onChange: (v: string) => void;
  testId: string;
}) {
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className={`${styles.control} ${styles.mono}`}
        list={list}
        value={value}
        maxLength={160}
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value.trim())}
        data-testid={testId}
      />
      {hint && <p className={styles.hint}>{hint}</p>}
    </div>
  );
}

function sorted(team: Record<string, { id: string; version: number }>): [string, string, number][] {
  return Object.entries(team)
    .map(([step, who]): [string, string, number] => [step, who.id, who.version])
    .sort(([a], [b]) => a.localeCompare(b));
}

function capital(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}
